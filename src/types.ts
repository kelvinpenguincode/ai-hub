export type ProviderId = 'anthropic' | 'openai' | 'google' | 'oaicompat' | 'cli'

export interface Usage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface ModelEntry {
  id: string
  provider: ProviderId
  label: string
  context: number | null
  maxOut: number | null
  price: { in: number; out: number } | null
  caps: {
    sampling: boolean
    thinking: 'adaptive' | 'always' | 'budget' | null
    effort: boolean
    thinkingOnByDefault?: boolean
  }
}

export interface Message {
  id: string
  role: 'user' | 'assistant'
  content: string
  reasoning?: string
  tools?: ToolEvent[]
  modelId?: string
  modelLabel?: string
  provider?: ProviderId
  usage?: Usage
  costUsd?: number | null
  switched?: boolean
  error?: string
  errorKind?: string
  attempts?: Attempt[] | null
  createdAt: number
}

export interface Conversation {
  id: string
  title: string
  agentId: string
  workspace?: string | null
  createdAt: number
  updatedAt: number
  messages: Message[]
}

export type Permission = 'read' | 'write' | 'full'

export interface Agent {
  id: string
  name: string
  system: string
  chain: string[]
  icon?: string
  accent?: string
  blurb?: string
  workspace?: string | null
  needsWorkspace?: boolean
  template?: string
  params: {
    effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
    thinking?: boolean
    showReasoning?: boolean
    maxTokens?: number
    temperature?: number
    thinkingBudget?: number
    permissions?: Permission
  }
}

export interface AgentTemplate {
  id: string
  name: string
  icon: string
  accent: string
  blurb: string
  needsWorkspace: boolean
}

export interface ToolEvent {
  phase: 'use' | 'result'
  id: string
  name?: string
  server?: string | null
  tool?: string
  kind?: 'mcp' | 'read' | 'write' | 'shell' | 'web' | 'agent' | 'other'
  target?: string | null
  isError?: boolean
  preview?: string | null
  done?: boolean
}

export interface WorkspaceRef {
  id: string
  name: string
  path: string
}

export interface FileEntry {
  name: string
  rel: string
  dir: boolean
  doc: boolean
  text: boolean
  size: number | null
  mtime: number | null
}

export interface CliInfo {
  id: string
  command: string
  label: string
  supportsMcp: boolean
  installed: boolean
  path: string | null
  launchVia: string | null
  entry: string | null
  authProblem?: string | null
}

export interface McpServer {
  name: string
  endpoint: string
  status: 'connected' | 'needs-auth' | 'error'
  statusText: string
}

export interface RateLimit {
  status: string | null
  resetsAt: number | null
  window: string | null
}

export interface Settings {
  agents: Agent[]
  budgets: Record<string, { monthlyUsd?: number; monthlyTokens?: number }>
  oaicompat: { baseURL: string; model: string }
  cli: Record<string, { command?: string; args?: string[]; format?: 'text' | 'ndjson' }>
  workspaces: WorkspaceRef[]
  failoverEnabled: boolean
  theme: string
}

export interface Attempt {
  modelId: string
  label: string
  outcome?: 'ok' | 'failed' | 'skipped'
  status?: 'start' | 'ok' | 'failed' | 'skipped'
  kind?: string
  detail?: string
  isFallback?: boolean
}

export interface KeyStatus {
  configured: boolean
  source: 'keychain' | 'env' | 'cli' | null
}

export interface Availability {
  modelId: string
  label: string
  provider: ProviderId | null
  blocked: string | null
  rateLimit?: RateLimit | null
  authProblem?: string | null
}

export interface UsageSummary {
  totals: { tokens: number; costUsd: number; costKnown: boolean }
  models: {
    modelId: string
    provider: ProviderId
    label: string
    input: number
    output: number
    cacheRead: number
    calls: number
    costUsd: number
    costKnown: boolean
  }[]
  daily: { day: string; tokens: number }[]
  monthToDate: Record<string, { tokens: number; costUsd: number; costKnown: boolean; calls: number }>
  budgets: Settings['budgets']
}

export interface Bootstrap {
  models: ModelEntry[]
  providers: Record<ProviderId, { id: ProviderId; label: string; keyEnv: string | null }>
  cliPresets: Record<string, { command: string; args: string[]; format: string }>
  keyStatus: Record<ProviderId, KeyStatus>
  keychainAvailable: boolean
  settings: Settings
  conversations: Conversation[]
  rates: Record<string, { in: number; out: number }>
}

export interface HubApi {
  bootstrap(): Promise<Bootstrap>
  send(p: { conversationId: string; content: string }): Promise<{
    streamId: string
    userMessage: Message
    assistantId: string
    conversation: Conversation
  }>
  abort(streamId: string): Promise<boolean>
  conversations: {
    create(p?: { title?: string; agentId?: string }): Promise<Conversation>
    update(p: { id: string; patch: Partial<Conversation> }): Promise<Conversation | null>
    remove(id: string): Promise<Conversation[]>
  }
  agents: {
    save(a: Agent): Promise<Agent[]>
    remove(id: string): Promise<Agent[]>
    templates(): Promise<AgentTemplate[]>
    fromTemplate(templateId: string): Promise<Agent>
  }
  workspace: {
    pick(): Promise<WorkspaceRef | null>
    forget(id: string): Promise<WorkspaceRef[]>
    list(p: { root: string; rel?: string }): Promise<{ missing: boolean; entries: FileEntry[] }>
    docs(p: { root: string }): Promise<{ missing: boolean; docs: FileEntry[] }>
    read(p: { root: string; rel: string }): Promise<{ rel: string; content: string; truncated: boolean; size: number }>
    write(p: { root: string; rel: string; content: string }): Promise<{ rel: string; size: number; mtime: number }>
    reveal(p: { root: string; rel?: string }): Promise<boolean>
  }
  integrations: {
    clis(): Promise<CliInfo[]>
    mcp(cliId?: string): Promise<{ supported: boolean; installed?: boolean; servers: McpServer[]; error?: string }>
    retryAuth(modelId?: string): Promise<boolean>
  }
  settings: {
    get(): Promise<Settings>
    patch(p: Partial<Settings>): Promise<Settings>
  }
  keys: {
    status(): Promise<{ status: Record<ProviderId, KeyStatus>; keychainAvailable: boolean }>
    set(providerId: ProviderId, value: string | null): Promise<Record<ProviderId, KeyStatus>>
  }
  rates: { set(modelId: string, rate: { in: number; out: number } | null): Promise<Record<string, { in: number; out: number }>> }
  usage: { summary(opts?: { since?: number }): Promise<UsageSummary> }
  availability(chain: string[]): Promise<Availability[]>
  onDelta(h: (p: { streamId: string; text: string }) => void): () => void
  onReason(h: (p: { streamId: string; text: string }) => void): () => void
  onNote(h: (p: { streamId: string; note: string }) => void): () => void
  onAttempt(h: (p: { streamId: string } & Attempt) => void): () => void
  onTool(h: (p: { streamId: string } & ToolEvent) => void): () => void
  onDone(h: (p: { streamId: string; message: Message; attempts: Attempt[] }) => void): () => void
  onError(h: (p: { streamId: string; message: Message }) => void): () => void
}

declare global {
  interface Window {
    hub: HubApi
  }
}
