/**
 * Alerte par courriel quand la session LinkedIn du serveur est bloquée.
 *
 * `bloquerSessionLinkedIn` n'écrit qu'une notification « push » : aucun abonnement push
 * n'existant, personne n'était prévenu. Ici, un passage périodique (chaque minute) envoie un
 * courriel aux membres de l'organisation : une première fois dans la minute qui suit le
 * blocage, puis un rappel toutes les 2 h tant que la session reste bloquée. `revoquee` est une
 * déconnexion voulue : aucune alerte.
 *
 * La table `notifications` sert de mémoire d'envoi (pas de colonne nouvelle) : une ligne par
 * destinataire, `channel = 'email'`, `event = 'linkedin.session_blocked_email'`, écrite
 * seulement APRÈS un envoi réussi. Un échec n'écrit rien, donc le passage suivant retente.
 * Lire-puis-envoyer-puis-écrire se fait sous un verrou consultatif de transaction par
 * organisation : deux passages rapprochés (ou deux instances) n'envoient pas deux fois.
 *
 * Rien de sensible dans le courriel : ni cookie, ni IP, ni détail d'erreur.
 */
import type { Pool } from 'pg';
import { envoyerCourriel, type ConfigGraph } from '@jay-reach/providers/mail';
import { resolveProviderCredentials } from '../credentials.js';
import { MICROSOFT_GRAPH_PROVIDER } from './releve-graph.js';

export const EVENEMENT_ALERTE_EMAIL = 'linkedin.session_blocked_email';
/** Événement dont les membres règlent la préférence (écran Mes notifications). */
const EVENEMENT_PREFERENCE = 'linkedin.session_blocked';
const INTERVALLE_RAPPEL_MS = 2 * 60 * 60 * 1000;
const SUJET = 'Jay Reach : la connexion LinkedIn est coupée';

const MOTIFS: Record<string, string> = {
  defi: 'LinkedIn demande une vérification.',
  cookie_refuse: 'LinkedIn a refusé la session enregistrée.',
  sortie_inattendue: 'La sortie réseau du serveur a changé.',
  disjoncteur: 'La collecte a été arrêtée par sécurité après trop d’échecs d’affilée.',
};

export interface DependancesAlerteSession {
  readonly pool: Pool;
  readonly envoyer: typeof envoyerCourriel;
  readonly maintenant: () => Date;
  readonly resoudreCredentials: (organizationId: string) => Promise<Record<string, string> | null>;
  readonly avertir: (message: string) => void;
}

export function dependancesAlerteSessionReelles(pool: Pool, encryptionKey?: string): DependancesAlerteSession {
  return {
    pool,
    envoyer: envoyerCourriel,
    maintenant: () => new Date(),
    resoudreCredentials: (org) => resolveProviderCredentials(pool, org, MICROSOFT_GRAPH_PROVIDER, { encryptionKey }),
    avertir: (message) => console.warn(message),
  };
}

function formaterDate(d: Date): string {
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Paris' }).format(d);
}

/** Corps HTML court ; `rappelHeures` non nul pour un rappel. */
export function composerCorps(motif: string, bloqueeLe: Date, rappelHeures: number | null): string {
  const lignes = [
    rappelHeures !== null ? `<p><strong>Rappel, coupée depuis ${rappelHeures} h.</strong></p>` : '',
    '<p>La connexion LinkedIn de Jay Reach est coupée.</p>',
    `<p>${MOTIFS[motif] ?? 'La session a été bloquée.'}</p>`,
    `<p>Coupée depuis le ${formaterDate(bloqueeLe)} (heure de Paris).</p>`,
    '<p>Les envois et la collecte LinkedIn sont à l’arrêt tant que le compte n’est pas reconnecté.</p>',
    '<p>Pour reprendre : Réglages &gt; LinkedIn &gt; Reconnecter.</p>',
  ];
  return lignes.join('');
}

interface SessionBloquee {
  organization_id: string;
  blocked_reason: string;
  blocked_at: Date | string | null;
}

async function alerterOrganisation(deps: DependancesAlerteSession, org: string): Promise<void> {
  const client = await deps.pool.connect();
  try {
    await client.query('begin');
    await client.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`${EVENEMENT_ALERTE_EMAIL}:${org}`]);
    // Relue sous verrou : l'état a pu changer (reconnexion, autre passage) depuis la liste.
    const sess = await client.query<SessionBloquee>(
      `select organization_id, blocked_reason, blocked_at from linkedin_server_sessions
        where organization_id = $1 and status = 'bloquee' and blocked_reason <> 'revoquee'`,
      [org],
    );
    const session = sess.rows[0];
    if (!session || !session.blocked_at) {
      await client.query('commit');
      return;
    }
    const bloqueeLe = new Date(session.blocked_at);
    const maintenant = deps.maintenant();

    const derniere = await client.query<{ derniere: Date | string | null }>(
      `select max(sent_at) as derniere from notifications where organization_id = $1 and event = $2`,
      [org, EVENEMENT_ALERTE_EMAIL],
    );
    const brute = derniere.rows[0]?.derniere ?? null;
    const derniereMs = brute ? new Date(brute).getTime() : null;
    const dejaAlerte = derniereMs !== null && derniereMs >= bloqueeLe.getTime();
    if (dejaAlerte && maintenant.getTime() - derniereMs < INTERVALLE_RAPPEL_MS) {
      await client.query('commit');
      return;
    }

    const membres = await client.query<{ user_id: string; email: string }>(
      `select m.user_id, u.email
         from memberships m
         join auth.users u on u.id = m.user_id
        where m.organization_id = $1
          and u.email is not null and u.email <> ''
          and not exists (
            select 1 from notification_preferences p
             where p.user_id = m.user_id and p.organization_id = m.organization_id
               and p.channel = 'email' and p.event = $2 and p.enabled = false)
        order by u.email`,
      [org, EVENEMENT_PREFERENCE],
    );
    if (membres.rows.length === 0) {
      deps.avertir(`[alerte-session-linkedin] org ${org} : aucun destinataire, alerte non envoyée`);
      await client.query('commit');
      return;
    }

    const credentials = await deps.resoudreCredentials(org);
    const tenantId = credentials?.tenant_id;
    const clientId = credentials?.client_id;
    const clientSecret = credentials?.client_secret;
    if (!tenantId || !clientId || !clientSecret) {
      deps.avertir(`[alerte-session-linkedin] org ${org} : graph_credentials_absentes, alerte non envoyée`);
      await client.query('commit');
      return;
    }
    const cfg: ConfigGraph = { tenantId, clientId, clientSecret };

    const boites = await client.query<{ identity: string }>(
      `select identity from senders
        where organization_id = $1 and kind = 'email' and is_active
        order by created_at limit 1`,
      [org],
    );
    const boite = boites.rows[0]?.identity;
    if (!boite) {
      deps.avertir(`[alerte-session-linkedin] org ${org} : aucune boîte email active, alerte non envoyée`);
      await client.query('commit');
      return;
    }

    const rappelHeures = dejaAlerte ? Math.max(1, Math.floor((maintenant.getTime() - bloqueeLe.getTime()) / 3_600_000)) : null;
    const corps = composerCorps(session.blocked_reason, bloqueeLe, rappelHeures);
    await deps.envoyer(cfg, boite, membres.rows.map((r) => r.email), SUJET, corps);

    await client.query(
      `insert into notifications (organization_id, user_id, event, payload, sent_at, channel)
       select $1, u, $4, jsonb_build_object('motif', $5::text), $3, 'email'
         from unnest($2::uuid[]) as u`,
      [org, membres.rows.map((r) => r.user_id), maintenant, EVENEMENT_ALERTE_EMAIL, session.blocked_reason],
    );
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Un passage : ne lève jamais (le worker et les autres tâches continuent). */
export async function alerterSessionLinkedInBloquee(deps: DependancesAlerteSession): Promise<void> {
  let orgs: string[];
  try {
    const res = await deps.pool.query<SessionBloquee>(
      `select organization_id, blocked_reason, blocked_at from linkedin_server_sessions
        where status = 'bloquee' and blocked_reason <> 'revoquee'`,
    );
    orgs = res.rows.map((r) => r.organization_id);
  } catch (err) {
    deps.avertir(`[alerte-session-linkedin] lecture impossible (${err instanceof Error ? err.name : 'erreur'})`);
    return;
  }
  for (const org of orgs) {
    try {
      await alerterOrganisation(deps, org);
    } catch (err) {
      // Le nom suffit : le message d'une erreur Graph ou Postgres peut porter une URL ou un hôte.
      deps.avertir(`[alerte-session-linkedin] org ${org} : envoi impossible (${err instanceof Error ? err.name : 'erreur'})`);
    }
  }
}
