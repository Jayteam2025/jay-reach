import { describe, expect, it } from 'vitest';
import type { ResolvedProvider } from '../providers/types.js';
import { createAnthropicLLM, type ClientMessages } from './anthropic.js';

type CreateParams = Parameters<ClientMessages['messages']['create']>[0];

function ctx(config: Record<string, unknown> = {}): ResolvedProvider {
  return {
    workspaceId: 'org-test',
    providerType: 'anthropic',
    apiKey: 'cle-factice',
    credentials: {},
    config,
  };
}

function clientFactice(reponse: Awaited<ReturnType<ClientMessages['messages']['create']>>) {
  const appels: CreateParams[] = [];
  const cles: string[] = [];
  const client = (apiKey: string): ClientMessages => {
    cles.push(apiKey);
    return {
      messages: {
        create: async (params) => {
          appels.push(params);
          return reponse;
        },
      },
    };
  };
  return { client, appels, cles };
}

const reponseTexte: Awaited<ReturnType<ClientMessages['messages']['create']>> = {
  content: [
    { type: 'text', text: 'Bonjour' },
    { type: 'text', text: 'le monde' },
  ],
  usage: { input_tokens: 12, output_tokens: 5 },
};

function resolveModel(tier: 'fast' | 'smart', config: Record<string, string | undefined>): string {
  return config[`model_${tier}`] ?? `defaut-${tier}`;
}

describe('createAnthropicLLM', () => {
  it('complete utilise model_smart de la config', async () => {
    const f = clientFactice(reponseTexte);
    const llm = createAnthropicLLM({ resolveModel, client: f.client });
    await llm.complete({ tier: 'smart', system: 's', user: 'u' }, ctx({ model_smart: 'modele-perso' }));
    expect(f.appels[0]?.model).toBe('modele-perso');
    expect(f.appels[0]?.thinking).toEqual({ type: 'disabled' });
    expect(f.cles).toEqual(['cle-factice']);
    expect(llm.type).toBe('anthropic');
    expect(llm.supportsBatch).toBe(false);
  });

  it('complete renvoie le texte et l usage', async () => {
    const f = clientFactice(reponseTexte);
    const llm = createAnthropicLLM({ resolveModel, client: f.client });
    const res = await llm.complete({ tier: 'fast', system: 's', user: 'u' }, ctx());
    expect(res).toEqual({ text: 'Bonjour\nle monde', usage: { input_tokens: 12, output_tokens: 5 } });
  });

  it('jsonMode ajoute la consigne JSON strict au system', async () => {
    const f = clientFactice(reponseTexte);
    const llm = createAnthropicLLM({ resolveModel, client: f.client });
    await llm.complete({ tier: 'smart', system: 'Sois bref.', user: 'u', jsonMode: true }, ctx());
    await llm.complete({ tier: 'smart', system: 'Sois bref.', user: 'u' }, ctx());
    expect(f.appels[0]?.system).toMatch(/^Sois bref\./);
    expect(f.appels[0]?.system).toMatch(/JSON/);
    expect(f.appels[1]?.system).toBe('Sois bref.');
  });

  it('une erreur du SDK se propage', async () => {
    const llm = createAnthropicLLM({
      resolveModel,
      client: () => ({
        messages: {
          create: async () => {
            throw new Error('rate limited');
          },
        },
      }),
    });
    await expect(llm.complete({ tier: 'fast', system: 's', user: 'u' }, ctx())).rejects.toThrow('rate limited');
  });

  it('resolveModel recoit le tier et la config reduite aux chaines, sa valeur est le model envoye', async () => {
    const f = clientFactice(reponseTexte);
    const recus: Array<{ tier: string; config: Record<string, string | undefined> }> = [];
    const llm = createAnthropicLLM({
      resolveModel: (tier, config) => {
        recus.push({ tier, config });
        return 'modele-injecte';
      },
      client: f.client,
    });
    await llm.complete({ tier: 'fast', system: 's', user: 'u' }, ctx({ model_fast: 'x', limite: 5, actif: true }));
    expect(recus).toEqual([{ tier: 'fast', config: { model_fast: 'x' } }]);
    expect(f.appels[0]?.model).toBe('modele-injecte');
  });
});
