/** Libellés français de CoreProtect-Watcher : natures d'incidents, états de propriété, statuts. */

export const KIND_LABEL: Record<string, string> = {
  theft: "Vol",
  theft_shared: "Vol entre copropriétaires",
  dupe: "Duplication",
  grief: "Grief",
  anomaly: "Anomalie",
  chat: "Propos / commande",
};

/** La nature « anomaly » couvre deux détecteurs : déco-reco (reconnexions répétées sans construire,
 *  sans victime) et TNT (posée dans la zone d'autrui, avec victime). */
export function anomalyLabel(victimUid: number | null | undefined): string {
  return victimUid === null || victimUid === undefined ? "Déco-reco" : "TNT";
}

/** Étiquette lisible d'un incident : la nature « anomaly » est affinée par la présence d'une victime. */
export function kindLabel(kind: string, victimUid?: number | null): string {
  return kind === "anomaly" ? anomalyLabel(victimUid) : KIND_LABEL[kind] ?? kind;
}

export const STATE_LABEL: Record<string, string> = {
  owned: "possédé",
  public: "public",
  shared: "partagé",
  ambiguous: "ambigu",
  untracked: "non suivi",
};

export const STATUS_LABEL: Record<string, string> = {
  new: "nouvel",
  seen: "vu",
  closed: "fermé",
  deleted: "supprimé",
};

export const STATUS_CLASS: Record<string, string> = { new: "st-new", seen: "st-seen", closed: "st-closed", deleted: "st-deleted" };

/** Signalement opérateur : bug (erreur du détecteur) ou faux positif. */
export const FLAG_LABEL: Record<string, string> = { bug: "bug", fp: "faux positif" };

export const FLAG_CLASS: Record<string, string> = { bug: "flag-bug", fp: "flag-fp" };

export const stateClass = (state: string): string => (state === "owned" ? "owned" : state === "public" ? "public" : state === "ambiguous" ? "ambiguous" : "untracked");

/** Couleur de la pastille de sévérité selon les paliers d'alerte. */
export const severityClass = (sev: number): string =>
  sev >= 80 ? "sev-critique" : sev >= 60 ? "sev-haut" : sev >= 40 ? "sev-moyen" : "sev-faible";

/** Palette stable des joueurs sur la carte et les graphes (par uid). */
const PALETTE = ["#3fa34d", "#5678a8", "#d29922", "#b07aa0", "#6fb3c6", "#c06a5f", "#8a909c", "#7fb3d5"];

export const playerColor = (uid: number): string => PALETTE[Math.abs(uid) % PALETTE.length];

/** Position d'un conteneur physique en texte lisible. */
export const coordText = (x: number | null, y: number | null, z: number | null): string =>
  x === null ? "?" : `x=${x} y=${y} z=${z}`;
