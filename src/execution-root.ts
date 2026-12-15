import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import type * as vscode from "vscode";

export type ExecutionRoot = { source: "workspace" | "custom"; path: string } | { source: "internal"; path?: undefined };

const preference = "symphony.executionRoot";

/** This choice belongs to the VS Code workspace, independently of GitLab account and management ownership. */
export class ExecutionRoots {
  constructor(private readonly state: vscode.Memento, private readonly workspace: Pick<typeof vscode.workspace, "workspaceFolders">) {}

  current(): ExecutionRoot {
    const saved = this.state.get<string>(preference);
    if (saved) { return { source: "custom", path: saved }; }
    const folders = this.workspace.workspaceFolders;
    const uri = folders?.length === 1 ? folders[0]?.uri : undefined;
    return uri?.scheme === "file" ? { source: "workspace", path: uri.fsPath } : { source: "internal" };
  }

  async select(uri: vscode.Uri): Promise<void> {
    if (uri.scheme !== "file" || !path.isAbsolute(uri.fsPath)) { throw new Error("請選擇本機資料夾。"); }
    const root = await writableRoot(uri.fsPath);
    await this.state.update(preference, root);
  }

  async reset(): Promise<void> { await this.state.update(preference, undefined); }
}

export async function writableRoot(folder: string): Promise<string> {
  try {
    if (!path.isAbsolute(folder)) { throw new Error(); }
    const root = await realpath(folder);
    if (!(await stat(root)).isDirectory()) { throw new Error(); }
    await access(root, constants.W_OK);
    return root;
  } catch {
    throw new Error("任務執行目錄不存在或無法寫入，請檢查權限或重新選擇目錄。");
  }
}
