/**
 * Premier adaptateur `LLMProvider` : Anthropic. Le client est injectable (tests sans réseau).
 * Même appel que `sujet-post-anthropic.ts` : `thinking` désactivé. La résolution du modèle est injectée
 * (`resolveModel`, obligatoire) : l'appelant (le worker) passe `resolveScoringModel` de `@jay-reach/core`,
 * car ce paquet ne doit pas importer core à l'exécution (son export pointe vers des sources .ts).
 */
import Anthropic from '@anthropic-ai/sdk';
import type { LLMProvider, LLMRequest, LLMResponse, ResolvedProvider } from '../providers/types.js';

const DEFAULT_MAX_TOKENS = 1024;
const JSON_ONLY_INSTRUCTION = 'Réponds uniquement par un JSON strict valide, sans texte autour ni bloc de code.';

/** Le sous-ensemble `messages.create` du SDK dont l'adaptateur a besoin. */
export interface ClientMessages {
  messages: {
    create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<{
      content: ReadonlyArray<{ type: string; text?: string }>;
      usage: { input_tokens: number; output_tokens: number };
    }>;
  };
}

/** Garde les seules surcharges de modèle (chaînes) d'une config de provider. */
function stringConfig(config: Record<string, unknown>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

export function createAnthropicLLM(deps: {
  resolveModel: (tier: LLMRequest['tier'], config: Record<string, string | undefined>) => string;
  client?: (apiKey: string) => ClientMessages;
}): LLMProvider {
  const makeClient = deps.client ?? ((apiKey: string): ClientMessages => new Anthropic({ apiKey }));
  return {
    type: 'anthropic',
    supportsBatch: false,
    async complete(req: LLMRequest, ctx: ResolvedProvider): Promise<LLMResponse> {
      const res = await makeClient(ctx.apiKey).messages.create({
        model: deps.resolveModel(req.tier, stringConfig(ctx.config)),
        max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
        ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
        thinking: { type: 'disabled' },
        system: req.jsonMode ? `${req.system}\n\n${JSON_ONLY_INSTRUCTION}` : req.system,
        messages: [{ role: 'user', content: req.user }],
      });
      const text = res.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text ?? '')
        .join('\n');
      return { text, usage: { input_tokens: res.usage.input_tokens, output_tokens: res.usage.output_tokens } };
    },
  };
}
