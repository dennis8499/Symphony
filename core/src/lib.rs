use serde::{de::DeserializeOwned, Deserialize, Serialize};
use wasm_bindgen::prelude::*;

const READY_LABEL: &str = "symphony:ready";
const MAX_BROWSER_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Deserialize)]
struct GitLabProject {
    id: u64,
    path_with_namespace: String,
    namespace: Option<Namespace>,
    default_branch: Option<String>,
    http_url_to_repo: Option<String>,
    #[serde(default)]
    archived: bool,
    issues_enabled: Option<bool>,
    issues_access_level: Option<String>,
}

#[derive(Deserialize)]
struct Namespace {
    full_path: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Project {
    id: u64,
    path: String,
    default_branch: Option<String>,
    remote_url: String,
}

#[derive(Deserialize)]
struct GitLabIssue {
    project_id: u64,
    iid: u64,
    title: String,
    description: Option<String>,
    state: String,
    #[serde(default)]
    labels: Vec<String>,
    #[serde(default)]
    assignees: Vec<Assignee>,
    assignee: Option<Assignee>,
    created_at: String,
    web_url: String,
}

#[derive(Deserialize)]
struct Assignee {
    id: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Issue {
    key: String,
    project_id: u64,
    iid: u64,
    title: String,
    description: Option<String>,
    labels: Vec<String>,
    created_at: String,
    web_url: String,
    ready: bool,
}

fn valid_id(id: u64) -> bool {
    (1..=MAX_BROWSER_INTEGER).contains(&id)
}

fn read<T: DeserializeOwned>(json: &str) -> Result<T, String> {
    serde_json::from_str(json).map_err(|err| {
        format!(
            "Invalid input at line {}, column {}",
            err.line(),
            err.column()
        )
    })
}

fn write<T: Serialize>(data: T) -> Result<String, String> {
    serde_json::to_string(&data).map_err(|_| "Cannot serialize orchestration data".into())
}

#[derive(Serialize)]
struct ReadableProject {
    id: u64,
    path: String,
}

fn group_projects(group: &str, json: &str) -> Result<Vec<GitLabProject>, String> {
    let prefix = format!("{group}/");
    let projects: Vec<GitLabProject> = read(json)?;
    Ok(projects
        .into_iter()
        .filter(|p| {
            let Some((parent, name)) = p.path_with_namespace.rsplit_once('/') else {
                return false;
            };
            valid_id(p.id)
                && !group.is_empty()
                && !name.is_empty()
                && (parent == group || parent.starts_with(&prefix))
                && p.namespace
                    .as_ref()
                    .and_then(|n| n.full_path.as_deref())
                    .is_none_or(|path| path == parent)
        })
        .collect())
}

#[wasm_bindgen]
pub fn reconciliation_projects(group: &str, json: &str) -> Result<String, String> {
    let readable: Vec<_> = group_projects(group, json)?
        .into_iter()
        .map(|p| ReadableProject {
            id: p.id,
            path: p.path_with_namespace,
        })
        .collect();
    write(readable)
}

fn projects(group: &str, json: &str) -> Result<String, String> {
    let projects: Vec<Project> = group_projects(group, json)?
        .into_iter()
        .filter(|p| {
            !p.archived
                && p.issues_enabled != Some(false)
                && p.issues_access_level.as_deref() != Some("disabled")
        })
        .filter_map(|p| {
            Some(Project {
                id: p.id,
                path: p.path_with_namespace,
                default_branch: p.default_branch,
                remote_url: p.http_url_to_repo.filter(|url| !url.is_empty())?,
            })
        })
        .collect();
    write(projects)
}

fn issues(user_id: u64, project_id: u64, json: &str) -> Result<String, String> {
    if !valid_id(user_id) || !valid_id(project_id) {
        return Err("Invalid GitLab user or project ID".into());
    }
    let issues: Vec<GitLabIssue> = read(json)?;
    let issues: Vec<Issue> = issues
        .into_iter()
        .filter(|issue| {
            issue.project_id == project_id
                && valid_id(issue.iid)
                && issue.state == "opened"
                && if issue.assignees.is_empty() {
                    issue.assignee.as_ref().is_some_and(|a| a.id == user_id)
                } else {
                    issue.assignees.iter().any(|a| a.id == user_id)
                }
        })
        .map(|issue| Issue {
            key: format!("{}:{}", issue.project_id, issue.iid),
            project_id: issue.project_id,
            iid: issue.iid,
            title: issue.title,
            description: issue.description,
            ready: issue.labels.iter().any(|label| label == READY_LABEL),
            labels: issue.labels,
            created_at: issue.created_at,
            web_url: issue.web_url,
        })
        .collect();
    write(issues)
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Queued,
    Running,
    WaitingForInput,
    RetryWaiting,
    Blocked,
    Review,
    Publishing,
    Published,
    NoChanges,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    phase: Phase,
    attempts: u8,
    retry_at: Option<u64>,
    message: Option<String>,
}

impl Default for Job {
    fn default() -> Self {
        Self {
            phase: Phase::Queued,
            attempts: 0,
            retry_at: None,
            message: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Event {
    Start,
    AwaitInput,
    AnswerInput,
    Pause,
    Retry,
    Rebuild,
    RequestRework,
    Recover,
    RunFailed {
        message: String,
        transient: bool,
        now: u64,
    },
    ReadyForReview,
    NoChanges,
    Publish,
    PublishFailed {
        message: String,
    },
    Published,
}

fn step(mut job: Job, event: Event) -> Result<Job, String> {
    let (phase, message, retry_at) = match event {
        Event::Start if matches!(job.phase, Phase::Queued | Phase::RetryWaiting) => {
            job.attempts = job.attempts.saturating_add(1);
            (Phase::Running, None, None)
        }
        Event::AwaitInput if job.phase == Phase::Running => (Phase::WaitingForInput, None, None),
        Event::AnswerInput if job.phase == Phase::WaitingForInput => (Phase::Running, None, None),
        Event::Pause if job.phase == Phase::WaitingForInput => return Ok(job),
        Event::Pause | Event::Recover if job.phase == Phase::Running => return Ok(Job::default()),
        Event::Recover if job.phase == Phase::Publishing => (
            Phase::Review,
            Some("Publishing was interrupted. Review and retry to check the remote result.".into()),
            None,
        ),
        Event::Recover => return Ok(job),
        Event::Pause if job.phase == Phase::RetryWaiting => return Ok(Job::default()),
        Event::Retry if matches!(job.phase, Phase::Blocked | Phase::RetryWaiting) => {
            return Ok(Job::default())
        }
        Event::Rebuild | Event::RequestRework if job.phase == Phase::Review => {
            return Ok(Job::default())
        }
        Event::RunFailed {
            message,
            transient,
            now,
        } if job.phase == Phase::Running => {
            let delay = match (transient, job.attempts) {
                (true, 1) => Some(30_000),
                (true, 2) => Some(60_000),
                _ => None,
            };
            match delay {
                Some(delay) => (
                    Phase::RetryWaiting,
                    Some(message),
                    Some(now.saturating_add(delay)),
                ),
                None => (Phase::Blocked, Some(message), None),
            }
        }
        Event::ReadyForReview if job.phase == Phase::Running => (Phase::Review, None, None),
        Event::NoChanges if job.phase == Phase::Running => (Phase::NoChanges, None, None),
        Event::Publish if job.phase == Phase::Review => (Phase::Publishing, None, None),
        Event::PublishFailed { message } if job.phase == Phase::Publishing => {
            (Phase::Review, Some(message), None)
        }
        Event::Published if job.phase == Phase::Publishing => (Phase::Published, None, None),
        _ => return Err(format!("Invalid operation in phase {:?}", job.phase)),
    };
    job.phase = phase;
    job.message = message;
    job.retry_at = retry_at;
    Ok(job)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    key: String,
    ready: bool,
    created_at: String,
    job: Option<Job>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tick {
    candidates: Vec<Candidate>,
    running: Option<String>,
    enabled: bool,
    now: u64,
}

#[derive(Serialize)]
struct Decision {
    stop: bool,
    next: Option<String>,
}

fn decide(tick: Tick) -> Decision {
    if let Some(running) = tick.running {
        let eligible = tick.candidates.iter().any(|c| c.key == running && c.ready);
        return Decision {
            stop: !tick.enabled || !eligible,
            next: None,
        };
    }
    if tick.candidates.iter().any(|c| {
        c.ready
            && c.job
                .as_ref()
                .is_some_and(|job| job.phase == Phase::WaitingForInput)
    }) {
        return Decision {
            stop: false,
            next: None,
        };
    }
    let next = tick
        .enabled
        .then(|| {
            tick.candidates
                .into_iter()
                .filter(|c| {
                    c.ready
                        && c.job.as_ref().is_none_or(|job| {
                            job.phase == Phase::Queued
                                || (job.phase == Phase::RetryWaiting
                                    && job.retry_at.is_some_and(|at| at <= tick.now))
                        })
                })
                .min_by(|a, b| (&a.created_at, &a.key).cmp(&(&b.created_at, &b.key)))
                .map(|c| c.key)
        })
        .flatten();
    Decision { stop: false, next }
}

#[wasm_bindgen]
pub fn parse_projects(group: &str, json: &str) -> Result<String, String> {
    projects(group, json)
}

#[wasm_bindgen]
pub fn parse_issues(user_id: &str, project_id: &str, json: &str) -> Result<String, String> {
    let user_id = user_id.parse().map_err(|_| "Invalid GitLab user ID")?;
    let project_id = project_id
        .parse()
        .map_err(|_| "Invalid GitLab project ID")?;
    issues(user_id, project_id, json)
}

#[wasm_bindgen]
pub fn transition(job: &str, event: &str) -> Result<String, String> {
    let job = read::<Option<Job>>(job)?.unwrap_or_default();
    write(step(job, read(event)?)?)
}

#[wasm_bindgen]
pub fn plan_tick(tick: &str) -> Result<String, String> {
    write(decide(read(tick)?))
}

#[wasm_bindgen]
pub fn build_prompt(issue: &str, workflow: &str) -> Result<String, String> {
    let issue: Issue = read(issue)?;
    let context = write(issue)?;
    let mut prompt = format!(
        "Implement the GitLab issue described in the JSON below in this repository. \
         Review the repository instructions, make the smallest complete change, run available local \
         checks, and summarize the result and any blockers. Leave the result in the local checkout for \
         the user to review. The extension handles publishing.\n\nIssue context (JSON):\n{context}\n"
    );
    if !workflow.trim().is_empty() {
        prompt.push_str("\nRepository WORKFLOW.md instructions:\n");
        prompt.push_str(workflow);
    }
    Ok(prompt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    #[test]
    fn reconciliation_does_not_expand_dispatch_eligibility() {
        let items = json!([
            {"id":1,"path_with_namespace":"team/repo","archived":true},
            {"id":2,"path_with_namespace":"team/sub/repo","issues_enabled":false,"http_url_to_repo":null},
            {"id":3,"path_with_namespace":"teams/repo"},
            {"id":4,"path_with_namespace":"team/repo","namespace":{"full_path":"other"}},
            {"id":5,"path_with_namespace":"team/ok","http_url_to_repo":"https://test/team/ok.git"}
        ]).to_string();
        let readable: Value = read(&reconciliation_projects("team", &items).unwrap()).unwrap();
        let eligible: Value = read(&projects("team", &items).unwrap()).unwrap();
        assert_eq!(readable.as_array().unwrap().len(), 3);
        assert_eq!(readable[1], json!({"id":2,"path":"team/sub/repo"}));
        assert_eq!(eligible.as_array().unwrap().len(), 1);
        assert_eq!(eligible[0]["id"], 5);
    }

    #[test]
    fn group_namespace_excludes_shared_and_sibling_prefix_projects() {
        let project = |id, namespace| {
            json!({"id": id, "path_with_namespace": format!("{namespace}/repo"),
            "namespace": {"full_path": namespace}, "default_branch": "main", "http_url_to_repo": "https://gitlab.test/repo.git"})
        };
        let input = json!([
            project(1, "team"),
            project(2, "team/nested"),
            project(3, "teams"),
            project(4, "another")
        ]);
        let data: Value =
            serde_json::from_str(&projects("team", &input.to_string()).unwrap()).unwrap();
        assert_eq!(data.as_array().unwrap().len(), 2);
        assert_eq!(data[0]["id"], 1);
        assert_eq!(data[1]["id"], 2);
        let mut documented = project(5, "team/nested");
        documented["namespace"] = json!({"id": 7, "path": "nested", "kind": "group"});
        let data: Value =
            serde_json::from_str(&projects("team", &json!([documented]).to_string()).unwrap())
                .unwrap();
        assert_eq!(data[0]["id"], 5);
    }

    #[test]
    fn only_open_assigned_issues_in_the_requested_project_are_candidates() {
        let issue = |iid, project, state, assignee, labels: Value| {
            json!({"iid": iid, "project_id": project,
            "title": "Issue", "state": state, "labels": labels, "assignees": [{"id": assignee}],
            "created_at": "2026-01-01T12:00:00Z", "web_url": "https://gitlab.test/team/repo/-/issues/1"})
        };
        let input = json!([
            issue(1, 8, "opened", 4, json!([READY_LABEL])),
            issue(2, 8, "opened", 4, json!([])),
            issue(3, 8, "opened", 5, json!([READY_LABEL])),
            issue(4, 8, "closed", 4, json!([READY_LABEL])),
            issue(1, 9, "opened", 4, json!([READY_LABEL]))
        ]);
        let data: Value = serde_json::from_str(&issues(4, 8, &input.to_string()).unwrap()).unwrap();
        assert_eq!(data.as_array().unwrap().len(), 2);
        assert_eq!(data[0]["key"], "8:1");
        assert_eq!(data[0]["ready"], true);
        assert_eq!(data[1]["ready"], false);
    }

    #[test]
    fn completed_and_published_work_is_not_dispatched_again() {
        let tick = json!({"enabled": true, "now": 500, "running": null, "candidates": [
            {"key": "2:1", "createdAt": "2025-01-01", "ready": true, "job": {"phase": "review", "attempts": 1}},
            {"key": "2:2", "createdAt": "2025-01-01", "ready": true, "job": {"phase": "published", "attempts": 1}},
            {"key": "2:3", "createdAt": "2026-01-01", "ready": true, "job": null},
            {"key": "2:4", "createdAt": "2026-02-01", "ready": true, "job": null}
        ]});
        let answer: Value = serde_json::from_str(&plan_tick(&tick.to_string()).unwrap()).unwrap();
        assert_eq!(answer, json!({"stop": false, "next": "2:3"}));
    }

    #[test]
    fn awaiting_user_input_preserves_the_task_and_blocks_other_issues() {
        let running = step(Job::default(), Event::Start).unwrap();
        let waiting = step(running, Event::AwaitInput).unwrap();
        assert_eq!(waiting.phase, Phase::WaitingForInput);
        let tick = json!({"enabled": true, "now": 500, "running": null, "candidates": [
            {"key": "2:1", "createdAt": "2025-01-01", "ready": true, "job": waiting},
            {"key": "2:2", "createdAt": "2025-01-02", "ready": true, "job": null}
        ]});
        let answer: Value = serde_json::from_str(&plan_tick(&tick.to_string()).unwrap()).unwrap();
        assert_eq!(answer, json!({"stop": false, "next": null}));
        let cancelled = json!({"enabled": true, "now": 500, "running": null, "candidates": [
            {"key": "2:1", "createdAt": "2025-01-01", "ready": false, "job": waiting},
            {"key": "2:2", "createdAt": "2025-01-02", "ready": true, "job": null}
        ]});
        let next: Value =
            serde_json::from_str(&plan_tick(&cancelled.to_string()).unwrap()).unwrap();
        assert_eq!(next, json!({"stop": false, "next": "2:2"}));
        assert_eq!(
            step(waiting, Event::AnswerInput).unwrap().phase,
            Phase::Running
        );
    }

    #[test]
    fn transient_failures_back_off_and_interrupted_publish_returns_to_review() {
        let mut job = step(Job::default(), Event::Start).unwrap();
        for (attempt, retry_at) in [(1, Some(30_100)), (2, Some(60_100)), (3, None)] {
            assert_eq!(job.attempts, attempt);
            job = step(
                job,
                Event::RunFailed {
                    message: "Offline".into(),
                    transient: true,
                    now: 100,
                },
            )
            .unwrap();
            assert_eq!(job.retry_at, retry_at);
            if retry_at.is_some() {
                job = step(job, Event::Start).unwrap();
            }
        }
        assert_eq!(job.phase, Phase::Blocked);
        let review = step(
            step(Job::default(), Event::Start).unwrap(),
            Event::ReadyForReview,
        )
        .unwrap();
        assert_eq!(
            step(step(review, Event::Publish).unwrap(), Event::Recover)
                .unwrap()
                .phase,
            Phase::Review
        );
    }

    #[test]
    fn rebuilding_a_review_requeues_without_reopening_published_jobs() {
        let review = step(
            step(Job::default(), Event::Start).unwrap(),
            Event::ReadyForReview,
        )
        .unwrap();
        assert!(step(Job::default(), Event::RequestRework).is_err());
        assert_eq!(
            step(review.clone(), Event::RequestRework).unwrap().phase,
            Phase::Queued
        );
        let queued = step(review.clone(), Event::Rebuild).unwrap();
        assert_eq!(queued.phase, Phase::Queued);
        assert_eq!(queued.attempts, 0);
        let published = step(step(review, Event::Publish).unwrap(), Event::Published).unwrap();
        assert!(step(published, Event::Rebuild).is_err());
    }
}
