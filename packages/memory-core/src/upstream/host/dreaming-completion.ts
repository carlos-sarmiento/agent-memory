type SubagentCompleteParams = {
  agentId: string;
  message: string;
  extraSystemPrompt?: string;
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type DreamingCompletion = { complete(params: SubagentCompleteParams): Promise<{ text: string }> };
