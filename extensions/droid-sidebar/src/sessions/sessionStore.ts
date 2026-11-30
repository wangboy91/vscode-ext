import * as vscode from 'vscode';
import { SessionSummary, TimelineItem } from '../protocol/types';

const SESSIONS_KEY = 'droidSidebar.sessions.v1';
const TIMELINE_PREFIX = 'droidSidebar.timeline.v1.';
const MAX_SESSIONS = 40;
const MAX_TIMELINE_ITEMS = 250;

export class SessionStore {
  constructor(private readonly state: vscode.Memento) {}

  public list(cwd?: string): SessionSummary[] {
    const all = this.state.get<SessionSummary[]>(SESSIONS_KEY, []);
    const filtered = cwd
      ? all.filter((s) => s.cwd.toLowerCase() === cwd.toLowerCase())
      : all;
    return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public upsert(summary: SessionSummary): void {
    const all = this.state.get<SessionSummary[]>(SESSIONS_KEY, []);
    const idx = all.findIndex((s) => s.id === summary.id);
    if (idx >= 0) {
      all[idx] = { ...all[idx], ...summary };
    } else {
      all.unshift(summary);
    }
    const trimmed = all
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_SESSIONS);
    void this.state.update(SESSIONS_KEY, trimmed);
  }

  public remove(sessionId: string): void {
    const all = this.state.get<SessionSummary[]>(SESSIONS_KEY, []);
    const next = all.filter((s) => s.id !== sessionId);
    void this.state.update(SESSIONS_KEY, next);
    void this.state.update(`${TIMELINE_PREFIX}${sessionId}`, undefined);
  }

  public saveTimeline(sessionId: string, items: TimelineItem[]): void {
    const compact = items.slice(-MAX_TIMELINE_ITEMS).map((item) => {
      if (item.kind === 'tool' && item.output && item.output.length > 4000) {
        return { ...item, output: item.output.slice(0, 4000) + '\n... (truncated)' };
      }
      return item;
    });
    void this.state.update(`${TIMELINE_PREFIX}${sessionId}`, compact);
  }

  public loadTimeline(sessionId: string): TimelineItem[] {
    return this.state.get<TimelineItem[]>(`${TIMELINE_PREFIX}${sessionId}`, []);
  }
}
