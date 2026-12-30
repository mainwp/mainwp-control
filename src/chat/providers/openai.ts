/**
 * OpenAI Provider for mainwpcontrol
 *
 * Implements LLM provider interface for OpenAI GPT models.
 */

import {
  type ChatOptions,
  type LLMProvider,
  type LLMResponse,
  type Message,
  type ProviderConfig,
  type ProviderCapabilities,
  type StreamChunk,
  registerProvider,
} from './provider.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import { sanitizeSingleLine } from '../../utils/terminal-sanitizer.js';

/**
 * Available OpenAI models
 */
const OPENAI_MODELS = [
  'gpt-6-luna',
  'gpt-6-sol',
] as const;

const DEFAULT_MODEL = OPENAI_MODELS[0];
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

const RETIRED_MODELS = new Set([
  'gpt-4o',
  'gpt-4o-2024-08-06',
  'gpt-4o-2024-11-20',
  'gpt-4o-mini',
  'gpt-4o-mini-2024-07-18',
  'gpt-4.1',
  'gpt-4.1-2025-04-14',
  'gpt-4.1-mini',
  'gpt-4.1-mini-2025-04-14',
  'gpt-4-turbo',
  'gpt-4-turbo-2024-04-09',
  'gpt-4',
  'gpt-4-0613',
  'gpt-3.5-turbo',
  'gpt-3.5-turbo-0125',
  'gpt-5-mini',
  'gpt-5-mini-2025-08-07',
]);

function isOpenAIEndpoint(baseUrl: string): boolean {
  try {
    const { hostname } = new URL(baseUrl);
    return hostname === 'api.openai.com' || hostname.endsWith('.api.openai.com');
  } catch {
    return false;
  }
}

/**
 * OpenAI provider implementation
 */
export class OpenAIProvider extends OpenAICompatibleProvider {
  readonly name = 'openai';
  readonly capabilities: ProviderCapabilities = {
    functionCalling: true,
    streaming: true,
    systemMessages: true,
    vision: true,
    maxContextLength: 1050000, // Default model context window
  };

  private readonly organization: string | undefined;
  private readonly usesOpenAIEndpoint: boolean;

  constructor(config: ProviderConfig) {
    const usesOpenAIEndpoint = isOpenAIEndpoint(config.baseUrl ?? DEFAULT_BASE_URL);
    // Custom endpoints choose which models and request fields they support.
    super(config, {
      baseUrl: DEFAULT_BASE_URL,
      model: usesOpenAIEndpoint ? DEFAULT_MODEL : 'gpt-4o-mini',
    });
    this.usesOpenAIEndpoint = usesOpenAIEndpoint;
    this.organization = config.organization;
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  getModels(): string[] {
    return [...OPENAI_MODELS];
  }

  protected override adjustRequestBody(
    body: Record<string, unknown>,
    model: string
  ): Record<string, unknown> {
    if (!this.usesOpenAIEndpoint) return body;

    const { max_tokens: maxTokens, ...requestBody } = body;
    if (maxTokens !== undefined) {
      requestBody['max_completion_tokens'] = maxTokens;
    }

    if (/^gpt-6-(?:luna|sol)(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) {
      requestBody['reasoning_effort'] = 'none';
    }
    return requestBody;
  }

  override async chat(messages: Message[], options?: ChatOptions): Promise<LLMResponse> {
    try {
      return await super.chat(messages, options);
    } catch (error) {
      throw this.translateModelError(error, options?.model ?? this.defaultModel);
    }
  }

  override async *chatStream(
    messages: Message[],
    options?: ChatOptions
  ): AsyncGenerator<StreamChunk, void, undefined> {
    try {
      yield* super.chatStream(messages, options);
    } catch (error) {
      throw this.translateModelError(error, options?.model ?? this.defaultModel);
    }
  }

  private translateModelError(error: unknown, model: string): unknown {
    if (
      this.usesOpenAIEndpoint &&
      RETIRED_MODELS.has(model) &&
      error instanceof Error &&
      error.message.startsWith('openai API error: 404 ')
    ) {
      return new Error(
        `OpenAI no longer offers the model "${sanitizeSingleLine(model)}". Choose another with --model or ` +
        `MAINWP_LLM_MODEL (for example, ${DEFAULT_MODEL}), or remove that setting to use the default.`
      );
    }
    return error;
  }

  protected getHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
    };

    if (this.organization) {
      headers['OpenAI-Organization'] = this.organization;
    }

    return headers;
  }
}

/**
 * Create OpenAI provider
 */
export function createOpenAIProvider(config: ProviderConfig): LLMProvider {
  return new OpenAIProvider(config);
}

// Register provider
registerProvider('openai', createOpenAIProvider);
