import type { CodeErreurTon } from '../../../app/actions/ton';

/** Un message par code d'erreur des actions du ton ; `{max}` est rempli par le composant. */
export type LibellesErreursTon = Record<CodeErreurTon, string>;
