import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

export interface DiscoveredRepo {
  id: string;
  name: string;
  path: string;
  relativePath: string;
}

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.cache',
  'dist',
  'build',
  'out',
  'bin',
  'obj',
  '.venv',
  'venv',
  '__pycache__',
  '.vs',
  '.idea',
  '.next',
  '.nuxt',
  'target',
  'vendor'
]);

function hasGitMarker(dirPath: string): boolean {
  try {
    return fs.existsSync(path.join(dirPath, '.git'));
  } catch {
    return false;
  }
}

/**
 * Discover all independent Git repositories inside the workspace folders,
 * supporting both root repos and non-Git parent folders containing multiple repos (up to maxDepth).
 */
export function discoverGitRepos(
  workspaceFolders: readonly vscode.WorkspaceFolder[] | undefined,
  maxDepth = 2
): DiscoveredRepo[] {
  if (!workspaceFolders || workspaceFolders.length === 0) {
    return [];
  }

  const seen = new Set<string>();
  const results: DiscoveredRepo[] = [];

  const addRepo = (repoPath: string, rootPath: string) => {
    const normKey = path.resolve(repoPath).toLowerCase();
    if (seen.has(normKey)) {
      return;
    }
    seen.add(normKey);
    const rel = path.relative(rootPath, repoPath).replace(/\\/g, '/');
    results.push({
      id: path.resolve(repoPath),
      name: path.basename(repoPath),
      path: path.resolve(repoPath),
      relativePath: rel || '.'
    });
  };

  const scanDir = (dirPath: string, rootPath: string, depth: number) => {
    if (hasGitMarker(dirPath)) {
      addRepo(dirPath, rootPath);
    }
    if (depth >= maxDepth) {
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) {
        continue;
      }
      scanDir(path.join(dirPath, entry.name), rootPath, depth + 1);
    }
  };

  for (const folder of workspaceFolders) {
    scanDir(folder.uri.fsPath, folder.uri.fsPath, 0);
  }

  // Sort: root repos ('.') first, then by relativePath
  results.sort((a, b) => {
    if (a.relativePath === '.' && b.relativePath !== '.') {
      return -1;
    }
    if (b.relativePath === '.' && a.relativePath !== '.') {
      return 1;
    }
    return a.relativePath.localeCompare(b.relativePath);
  });

  return results;
}
