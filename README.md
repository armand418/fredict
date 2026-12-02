# Fredict — predict with your friends

Marchés prédictifs privés pour groupes Telegram, sur Solana (devnet, mises en SOL de test).
Le groupe crée ses propres questions, chacun mise OUI ou NON, et le résultat est proposé
(par l'IA ou le créateur) puis peut être contesté : en cas de litige, les parieurs votent.
Les fonds restent dans le programme Solana, jamais dans le bot.

## Structure

```
fredict/
  program/
    src/lib.rs              ← le programme Solana (Anchor)
    tests/fredict.test.ts   ← test de bout en bout (2 scénarios)
```

## Déployer avec Solana Playground

1. Ouvre https://beta.solpg.io et crée un projet **Anchor (Rust)** nommé `fredict`.
2. Remplace le contenu de `src/lib.rs` par celui de `program/src/lib.rs`.
3. **Wallet** : clique sur « Not connected » en bas à gauche → crée le wallet Playground.
   Vérifie en bas que le réseau est **devnet**.
4. **SOL de test** : il faut environ **5 SOL** (le déploiement en consomme 2 à 3, les tests ~1).
   - Dans le terminal Playground : `solana airdrop 2` (à répéter, c'est limité), ou
   - sur https://faucet.solana.com avec l'adresse du wallet Playground.
5. Onglet **Build & Deploy** → **Build**, puis **Deploy**.
   Playground remplit tout seul l'identifiant du programme (`declare_id!`).
6. **Tests** : dans l'explorateur de fichiers, remplace le fichier du dossier `tests/` par
   `program/tests/fredict.test.ts`, puis clique sur **Test** (ou tape `test` dans le terminal).
   Les deux scénarios durent 2 à 3 minutes : ils attendent réellement les dates de fin.

## Fonctionnement du programme

| Instruction | Qui | Quand |
|---|---|---|
| `create_market` | n'importe qui | crée un marché pour un groupe (`chat_id`) |
| `open_position` + `place_bet` | parieur | avant la date de fin (envoyés ensemble par le bot) |
| `propose` | agent IA / créateur | après la date de fin, avec une caution |
| `dispute` | un parieur | pendant le délai de contestation, même caution |
| `vote` | chaque parieur, une fois | pendant le vote (une personne = une voix) |
| `finalize` | n'importe qui (le bot) | fin du délai de contestation ou du vote |
| `claim` | parieur | récupère ses gains (ou son remboursement) |
| `claim_bond` | celui qui avait raison | récupère les cautions |

Règles :
- Pari mutuel sans frais : gain = mise gagnante × pot total ÷ total du côté gagnant.
- Vote : la majorité l'emporte ; en cas d'égalité ou sans vote, la proposition est maintenue.
  Celui qui avait raison (proposeur ou contestataire) récupère les deux cautions.
- Résultat « Invalide » (question ambiguë) ou personne sur le côté gagnant : tout le monde est remboursé.
- Adresse d'un marché : PDA `["market", chat_id (i64 LE), market_id (u64 LE)]`.
  Adresse d'une position : PDA `["position", market, user]`.

Limite connue (acceptable pour la démo) : n'importe qui peut faire la première proposition
après la date de fin ; une mauvaise proposition se corrige par la contestation et le vote.
