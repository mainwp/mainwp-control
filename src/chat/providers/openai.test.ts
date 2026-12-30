import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatEngine } from '../chat-engine.js';
import type { Ability, AbilitiesExecutor } from '../../core/abilities-executor.js';
import { LocalProvider } from './local.js';
import { OpenAIProvider } from './openai.js';
import { OpenRouterProvider } from './openrouter.js';
import type { ChatOptions, LLMProvider, Message } from './provider.js';

const mockFetch = vi.fn<typeof fetch>();
const messages: Message[] = [{ role: 'user', content: 'List sites' }];
const tools = [{
  name: 'mainwp__list-sites-v1',
  description: 'List sites',
  parameters: { type: 'object', properties: {} },
}];
const apiTools = tools.map((tool) => ({ type: 'function', function: tool }));
const answer = { content: 'One site' };
const lookalike = 'https://api.openai.com.example.test/v1';

function completion(stream: boolean, message: object, finishReason = 'stop'): Response {
  if (stream) {
    const chunk = { choices: [{ index: 0, delta: message, finish_reason: finishReason }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  }
  return Response.json({
    id: 'response-test',
    model: 'test-model',
    choices: [{ index: 0, message, finish_reason: finishReason }],
  });
}

function requestBody(index = 0): string {
  const body = mockFetch.mock.calls[index]?.[1]?.body;
  if (typeof body !== 'string') throw new Error(`Missing request body at call ${index}`);
  return body;
}

async function request(provider: LLMProvider, stream: boolean, options?: ChatOptions): Promise<void> {
  if (stream) {
    const chunks = [];
    for await (const chunk of provider.chatStream(messages, options)) chunks.push(chunk);
  } else {
    await provider.chat(messages, options);
  }
}

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  mockFetch.mockReset();
});

it('advertises the current OpenAI models and context length', () => {
  const provider = new OpenAIProvider({ apiKey: 'test-key' });
  expect(provider.getModels()).toEqual(['gpt-6-luna', 'gpt-6-sol']);
  expect(provider.capabilities.maxContextLength).toBe(1050000);
});

describe.each([{ stream: true }, { stream: false }])('Chat Completions (stream: $stream)', ({ stream }) => {
  const wireMode = stream ? { stream: true } : {};

  it.each([{}, { baseUrl: 'https://eu.api.openai.com/v1' }])('defaults to Luna with tools at %j', async (config) => {
    mockFetch.mockResolvedValueOnce(completion(stream, answer));

    await request(new OpenAIProvider({ apiKey: 'test-key', ...config }), stream, { tools });

    expect(JSON.parse(requestBody())).toStrictEqual({
      model: 'gpt-6-luna',
      messages,
      ...wireMode,
      tools: apiTools,
      tool_choice: 'auto',
      reasoning_effort: 'none',
    });
  });

  it('keeps temperature and sends the current token limit field', async () => {
    mockFetch.mockResolvedValueOnce(completion(stream, answer));

    await request(new OpenAIProvider({ apiKey: 'test-key' }), stream, { temperature: 0, maxTokens: 123 });

    expect(JSON.parse(requestBody())).toStrictEqual({
      model: 'gpt-6-luna',
      messages,
      ...wireMode,
      temperature: 0,
      max_completion_tokens: 123,
      reasoning_effort: 'none',
    });
  });

  it.each([
    ['gpt-6-sol', 'none'],
    ['gpt-6-sol-2026-07-14', 'none'],
    ['gpt-6-luna-2026-07-14', 'none'],
    ['gpt-5.4', undefined],
    ['gpt-4o', undefined],
    ['gpt-6-sol-preview', undefined],
  ])('passes through %s with reasoning effort %s', async (model, effort) => {
    mockFetch.mockResolvedValueOnce(completion(stream, answer));

    await request(new OpenAIProvider({ apiKey: 'test-key' }), stream, { model });

    expect(JSON.parse(requestBody())).toStrictEqual({
      model,
      messages,
      ...wireMode,
      ...(effort ? { reasoning_effort: effort } : {}),
    });
  });

  it('keeps function calling enabled through the tool result and final answer', async () => {
    const ability: Ability = {
      name: 'mainwp/list-sites-v1',
      label: 'List sites',
      description: 'List sites',
      category: 'sites',
      input_schema: { type: 'object', properties: {} },
      meta: { annotations: { readonly: true, destructive: false, idempotent: true } },
    };
    const executor = {
      listAbilities: vi.fn(async () => [ability]),
      getAbility: vi.fn(async () => ability),
      execute: vi.fn(async () => ({ success: true, data: [{ id: 1 }] })),
    };
    const nativeCall = {
      id: 'call_list_sites',
      type: 'function',
      function: { name: 'mainwp__list-sites-v1', arguments: '{}' },
    };
    mockFetch
      .mockResolvedValueOnce(completion(stream, {
        content: null,
        tool_calls: [stream ? { ...nativeCall, index: 0 } : nativeCall],
      }, 'tool_calls'))
      .mockResolvedValueOnce(completion(stream, answer));
    const engine = new ChatEngine({
      provider: new OpenAIProvider({ apiKey: 'test-key' }),
      executor: executor as unknown as AbilitiesExecutor,
      stream,
    });

    const responses = await engine.sendMessage('List sites');

    expect(executor.execute).toHaveBeenCalledOnce();
    expect(responses.at(-1)).toMatchObject({ type: 'message', content: 'One site' });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    for (const index of [0, 1]) {
      expect(JSON.parse(requestBody(index))).toMatchObject({
        ...wireMode,
        model: 'gpt-6-luna',
        reasoning_effort: 'none',
        tool_choice: 'auto',
      });
    }
    expect(JSON.parse(requestBody(1))).toMatchObject({
      messages: expect.arrayContaining([
        { role: 'assistant', content: null, tool_calls: [nativeCall] },
        { role: 'tool', content: '[{"id":1}]', tool_call_id: nativeCall.id },
      ]),
    });
  });

  it.each([
    {
      name: 'custom default',
      provider: new OpenAIProvider({ apiKey: 'test-key', baseUrl: 'https://custom.example.test/v1' }),
      model: 'gpt-4o-mini',
      override: {},
    },
    {
      name: 'lookalike with override',
      provider: new OpenAIProvider({ apiKey: 'test-key', baseUrl: lookalike, defaultModel: 'gpt-6-sol' }),
      model: 'gpt-6-sol',
      override: {},
    },
    { name: 'OpenRouter', provider: new OpenRouterProvider({ apiKey: 'test-key' }), model: 'gpt-6-sol', override: { model: 'gpt-6-sol' } },
    { name: 'local', provider: new LocalProvider({ apiKey: 'test-key' }), model: 'gpt-6-sol', override: { model: 'gpt-6-sol' } },
  ])('preserves the exact $name request', async ({ provider, model, override }) => {
    mockFetch.mockResolvedValueOnce(completion(stream, answer));

    await request(provider, stream, { ...override, temperature: 0.3, maxTokens: 123, tools });

    expect(requestBody()).toBe(JSON.stringify({
      model,
      messages,
      ...wireMode,
      temperature: 0.3,
      max_tokens: 123,
      tools: apiTools,
      tool_choice: 'auto',
    }));
  });

  it.each(['gpt-4o', 'gpt-4-turbo', 'gpt-4o-mini-2024-07-18', 'gpt-5-mini-2025-08-07'])(
    'explains a 404 for retired model %s without retrying', async (model) => {
      mockFetch.mockResolvedValueOnce(new Response('model missing', { status: 404 }));

      await expect(request(new OpenAIProvider({ apiKey: 'test-key' }), stream, { model }))
        .rejects.toThrow(new Error(
          `OpenAI no longer offers the model "${model}". Choose another with --model or MAINWP_LLM_MODEL (for example, gpt-6-luna), or remove that setting to use the default.`
        ));

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(requestBody())).toMatchObject({ model });
    }
  );

  it.each([
    { baseUrl: 'https://api.openai.com/v1', status: 404, model: 'unlisted-model' },
    { baseUrl: 'https://api.openai.com/v1', status: 404, model: 'gpt-4o\u001b[0m' },
    { baseUrl: 'https://api.openai.com/v1', status: 401, model: 'gpt-4o' },
    { baseUrl: lookalike, status: 404, model: 'gpt-4o' },
  ])('preserves the original $status error at $baseUrl for "$model"', async ({ baseUrl, status, model }) => {
    mockFetch.mockResolvedValueOnce(new Response('request failed', { status }));

    await expect(request(new OpenAIProvider({ apiKey: 'test-key', baseUrl }), stream, { model }))
      .rejects.toThrow(new Error(`openai API error: ${status} request failed`));

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(requestBody())).toMatchObject({ model });
  });
});
