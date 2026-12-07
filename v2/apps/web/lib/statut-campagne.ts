import type { CampaignStatus } from '@jay-reach/core';
import type { PuceTon } from '../components/ui';

/** Ton de puce de chaque statut de campagne : source unique des écrans qui l'affichent. */
export const TON_STATUT_CAMPAGNE: Record<CampaignStatus, PuceTon> = {
  active: 'bon',
  paused: 'attention',
  draft: 'info',
  archived: 'gris',
};
