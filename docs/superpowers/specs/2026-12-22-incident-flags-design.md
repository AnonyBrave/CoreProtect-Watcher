# Signalement « bug / faux positif » d'incident — design court

Date : 2026-12-22 · Statut : approuvé par l'exploitant (« oui va y »)

## Intent / pourquoi

L'exploitant veut pouvoir signaler certains événements détectés comme **bugs** (erreur du programme) ou **faux positifs** (pas un vrai problème), pour que l'assistant puisse les consulter plus tard et corriger/modifier le programme à la demande.

## Goals

- Marquer un incident (`flag`) : `bug`, `fp` (faux positif), ou retirer le signalement.
- Ces incidents sont exclus du score des joueurs (comme `status='deleted'`).
- Consultables/filtrables depuis l'UI (onglet Alertes) et via un script lecture seule.

## Non-goals

- Pas de workflow/statut supplémentaire (`new|seen|closed|deleted` inchangés).
- Pas de suppression physique des incidents ; le signalement est réversible.
- Pas de modification du cycle de détection en place.

## Contraintes

- Migration douce obligée (`ensureColumn`) : la base de production ne doit jamais être réinitialisée.
- Mutations d'admin protégées par le jeton `x-admin-token` (route POST existante).
- Tests uniquement sur copie locale de la base ; déploiement via bouton « Mettre à jour » DockGe.

## Approches

1. Deux nouveaux statuts `bug`/`faux_positif` — rejeté : sème le workflow statut.
2. Colonne `flag` séparée (`NULL|'bug'|'fp'`) — **retenu** : orthogonal au statut, queryable, migrable sans reset.
3. Réutiliser `note` texte — rejeté : non filtrable/retrouvable.

## Décisions

- `flag` : `ensureColumn("incident","flag","TEXT")`, valeurs `bug`, `fp`, ou NULL.
- API : le PATCH `/api/incidents/:id` accepte `flag ∈ {bug, fp, null}` (admin requis).
- Score : `computeScores` exclut `status='deleted' OR flag IS NOT NULL`.
- UI : boutons dans « Suivi administrateur », chip dans les listes, filtre « signalement » dans la barre de filtres.
- Script `scripts/list-flags.mjs` : lecture seule, liste les incidents flaggés (id, kind, statut, flag, note, acteur).
- Les incidents flaggés restent visibles dans les listes (contrairement à `deleted`) : le signalement est une annotation, pas un masquage.

## Reste au builder

Détails d'implémentation (noms internes, ordre des boutons, texte du chip) au bon sens près des conventions existantes.