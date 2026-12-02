// Tests de bout en bout de Fredict, à lancer dans Solana Playground (bouton "Test").
// Ils tournent sur devnet, avec le wallet Playground (Alice) et deux wallets de test (Bob, Carol)
// financés depuis celui d'Alice. Il faut environ 2 SOL de devnet sur le wallet Playground.
// Durée : 2 à 3 minutes, car on attend réellement les dates de fin et les délais.

const SOL = web3.LAMPORTS_PER_SOL;
const CHAT_ID = -1001234567890; // les groupes Telegram ont des identifiants négatifs

const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const i64 = (n: number) => new anchor.BN(n).toTwos(64).toArrayLike(Buffer, "le", 8);
const u64 = (n: number) => new anchor.BN(n).toArrayLike(Buffer, "le", 8);

const marketPda = (chatId: number, marketId: number) =>
  web3.PublicKey.findProgramAddressSync(
    [Buffer.from("market"), i64(chatId), u64(marketId)],
    pg.program.programId
  )[0];

const positionPda = (market: web3.PublicKey, user: web3.PublicKey) =>
  web3.PublicKey.findProgramAddressSync(
    [Buffer.from("position"), market.toBuffer(), user.toBuffer()],
    pg.program.programId
  )[0];

// Heure de la blockchain (le programme utilise celle-ci, pas l'heure de ton PC).
async function chainTime(): Promise<number> {
  const slot = await pg.connection.getSlot();
  return (await pg.connection.getBlockTime(slot)) as number;
}

async function waitUntil(ts: number) {
  while ((await chainTime()) <= ts) await sleep(2);
}

async function fund(to: web3.PublicKey, sol: number) {
  const tx = new web3.Transaction().add(
    web3.SystemProgram.transfer({
      fromPubkey: pg.wallet.publicKey,
      toPubkey: to,
      lamports: Math.round(sol * SOL),
    })
  );
  await pg.program.provider.sendAndConfirm(tx);
}

const balance = (pk: web3.PublicKey) => pg.connection.getBalance(pk);

// Ouvre la position (si besoin) et mise, dans une seule transaction — comme le fera le bot.
async function bet(
  market: web3.PublicKey,
  user: web3.Keypair | null, // null = Alice (wallet Playground)
  side: "yes" | "no",
  sol: number
) {
  const userPk = user ? user.publicKey : pg.wallet.publicKey;
  const position = positionPda(market, userPk);
  const pre = [];
  if ((await pg.connection.getAccountInfo(position)) === null) {
    pre.push(
      await pg.program.methods
        .openPosition()
        .accounts({ market, position, user: userPk, systemProgram: web3.SystemProgram.programId })
        .instruction()
    );
  }
  await pg.program.methods
    .placeBet({ [side]: {} } as any, new anchor.BN(Math.round(sol * SOL)))
    .accounts({ market, position, user: userPk, systemProgram: web3.SystemProgram.programId })
    .preInstructions(pre)
    .signers(user ? [user] : [])
    .rpc();
}

async function createMarket(marketId: number, question: string, closeIn: number, disputeWindow: number, voteWindow: number, bondSol: number) {
  const market = marketPda(CHAT_ID, marketId);
  const closeTs = (await chainTime()) + closeIn;
  await pg.program.methods
    .createMarket(
      new anchor.BN(CHAT_ID),
      new anchor.BN(marketId),
      question,
      new anchor.BN(closeTs),
      new anchor.BN(disputeWindow),
      new anchor.BN(voteWindow),
      new anchor.BN(Math.round(bondSol * SOL))
    )
    .accounts({ market, creator: pg.wallet.publicKey, systemProgram: web3.SystemProgram.programId })
    .rpc();
  return { market, closeTs };
}

const near = (actual: number, expected: number, label: string) =>
  assert(Math.abs(actual - expected) < 0.002 * SOL, `${label} : attendu ≈ ${expected / SOL} SOL, obtenu ${actual / SOL} SOL`);

describe("Fredict", () => {
  const bob = web3.Keypair.generate();
  const carol = web3.Keypair.generate();

  it("finance Bob et Carol", async function () {
    this.timeout(60_000);
    await fund(bob.publicKey, 0.5);
    await fund(carol.publicKey, 0.3);
  });

  it("scénario 1 : pas de contestation, OUI gagne", async function () {
    this.timeout(300_000);
    const { market, closeTs } = await createMarket(Date.now(), "Lucas valide son semestre ?", 25, 15, 20, 0.05);

    await bet(market, null, "yes", 0.1); // Alice : 0,1 OUI
    await bet(market, bob, "no", 0.3); // Bob : 0,3 NON

    let m = await pg.program.account.market.fetch(market);
    assert(m.yesTotal.toNumber() === 0.1 * SOL, "total OUI");
    assert(m.noTotal.toNumber() === 0.3 * SOL, "total NON");

    // Parier après la date de fin doit échouer.
    await waitUntil(closeTs);
    let failed = false;
    try { await bet(market, bob, "no", 0.01); } catch { failed = true; }
    assert(failed, "un pari après la date de fin aurait dû être refusé");

    // L'agent IA (ici Alice) propose OUI, personne ne conteste.
    await pg.program.methods.propose({ yes: {} } as any)
      .accounts({ market, proposer: pg.wallet.publicKey, systemProgram: web3.SystemProgram.programId })
      .rpc();
    m = await pg.program.account.market.fetch(market);
    await waitUntil(m.proposalTs.toNumber() + m.disputeWindow.toNumber());
    await pg.program.methods.finalize().accounts({ market }).rpc();

    m = await pg.program.account.market.fetch(market);
    assert(JSON.stringify(m.finalOutcome) === JSON.stringify({ yes: {} }), "résultat final = OUI");

    // Alice récupère tout le pot (0,4 SOL) puis sa caution (0,05 SOL).
    const before = await balance(pg.wallet.publicKey);
    await pg.program.methods.claim()
      .accounts({ market, position: positionPda(market, pg.wallet.publicKey), user: pg.wallet.publicKey })
      .rpc();
    await pg.program.methods.claimBond().accounts({ market, user: pg.wallet.publicKey }).rpc();
    near((await balance(pg.wallet.publicKey)) - before, 0.45 * SOL, "gain d'Alice");

    // Bob a perdu : son claim ne lui rapporte rien.
    const bobBefore = await balance(bob.publicKey);
    await pg.program.methods.claim()
      .accounts({ market, position: positionPda(market, bob.publicKey), user: bob.publicKey })
      .signers([bob]).rpc();
    near((await balance(bob.publicKey)) - bobBefore, 0, "gain de Bob");
    console.log("✅ Scénario 1 OK — marché", market.toBase58());
  });

  it("scénario 2 : proposition fausse, contestation, le vote donne NON", async function () {
    this.timeout(300_000);
    const { market, closeTs } = await createMarket(Date.now(), "Il neige à Paris samedi ?", 30, 20, 30, 0.02);

    await bet(market, null, "yes", 0.1); // Alice OUI
    await bet(market, bob, "no", 0.1); // Bob NON
    await bet(market, carol, "no", 0.1); // Carol NON

    await waitUntil(closeTs);
    // Alice propose OUI (à tort)…
    await pg.program.methods.propose({ yes: {} } as any)
      .accounts({ market, proposer: pg.wallet.publicKey, systemProgram: web3.SystemProgram.programId })
      .rpc();
    // …Bob conteste en déposant la même caution.
    await pg.program.methods.dispute()
      .accounts({ market, position: positionPda(market, bob.publicKey), disputer: bob.publicKey, systemProgram: web3.SystemProgram.programId })
      .signers([bob]).rpc();

    // Vote : Alice OUI, Bob NON, Carol NON.
    const vote = (user: web3.Keypair | null, side: string) => {
      const pk = user ? user.publicKey : pg.wallet.publicKey;
      return pg.program.methods.vote({ [side]: {} } as any)
        .accounts({ market, position: positionPda(market, pk), user: pk })
        .signers(user ? [user] : []).rpc();
    };
    await vote(null, "yes");
    await vote(bob, "no");
    await vote(carol, "no");

    // Voter deux fois doit échouer.
    let failed = false;
    try { await vote(carol, "no"); } catch { failed = true; }
    assert(failed, "un double vote aurait dû être refusé");

    let m = await pg.program.account.market.fetch(market);
    await waitUntil(m.voteEnd.toNumber());
    await pg.program.methods.finalize().accounts({ market }).rpc();

    m = await pg.program.account.market.fetch(market);
    assert(JSON.stringify(m.finalOutcome) === JSON.stringify({ no: {} }), "résultat final = NON");
    assert(m.bondWinner.equals(bob.publicKey), "Bob gagne les cautions");

    // Bob : 0,15 de gains + 0,04 de cautions. Carol : 0,15.
    const bobBefore = await balance(bob.publicKey);
    await pg.program.methods.claim()
      .accounts({ market, position: positionPda(market, bob.publicKey), user: bob.publicKey })
      .signers([bob]).rpc();
    await pg.program.methods.claimBond().accounts({ market, user: bob.publicKey }).signers([bob]).rpc();
    near((await balance(bob.publicKey)) - bobBefore, 0.19 * SOL, "gain de Bob");

    const carolBefore = await balance(carol.publicKey);
    await pg.program.methods.claim()
      .accounts({ market, position: positionPda(market, carol.publicKey), user: carol.publicKey })
      .signers([carol]).rpc();
    near((await balance(carol.publicKey)) - carolBefore, 0.15 * SOL, "gain de Carol");

    // Alice ne peut pas réclamer les cautions.
    failed = false;
    try { await pg.program.methods.claimBond().accounts({ market, user: pg.wallet.publicKey }).rpc(); } catch { failed = true; }
    assert(failed, "Alice n'aurait pas dû pouvoir réclamer les cautions");
    console.log("✅ Scénario 2 OK — marché", market.toBase58());
  });
});
