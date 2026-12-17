import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import type * as vscode from "vscode";

export type ExecutionRoot = { source: "workspace" | "custom"; path: string } | { source: "internal"; path?: undefined };

const preference = "symphony.executionRoot";

/** Execution roots are kept in VS Code workspace state, scoped to a local folder when one is selected. */
export class ExecutionRoots {
  constructor(private readonly state: vscode.Memento, private readonly workspace: Pick<typeof vscode.workspace, "workspaceFolders">,
    private readonly workspaceId = "", private readonly folderScoped = false) {}

  private get preferenceKey(): string {
    return this.folderScoped ? `${preference}.${this.workspaceId}` : preference;
  }

  async initialize(): Promise<void> {
    if (!this.folderScoped || this.state.get<string>(this.preferenceKey) !== undefined) { return; }
    const previous = this.state.get<string>(preference);
    if (previous !== undefined) {
      await this.state.update(this.preferenceKey, previous);
      await this.state.update(preference, undefined);
    }
  }

  current(): ExecutionRoot {
    const saved = this.state.get<string>(this.preferenceKey);
    if (saved) { return { source: "custom", path: saved }; }
    const folders = this.workspace.workspaceFolders;
    const uri = folders?.length === 1 ? folders[0]?.uri : undefined;
    return uri?.scheme === "file" ? { source: "workspace", path: uri.fsPath } : { source: "internal" };
  }

  async select(uri: vscode.Uri): Promise<void> {
    if (uri.scheme !== "file" || !path.isAbsolute(uri.fsPath)) { throw new Error("請選擇本機資料夾。"); }
    const root = await writableRoot(uri.fsPath);
    await this.state.update(this.preferenceKey, root);
  }

  async reset(): Promise<void> { await this.state.update(this.preferenceKey, undefined); }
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
