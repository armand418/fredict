// Fredict end-to-end tests, to run in Solana Playground ("Test" button).
// They run on devnet with the Playground wallet (Alice) and two test wallets (Bob, Carol)
// funded from Alice's wallet. The Playground wallet needs about 2 devnet SOL.
// Duration: 2 to 3 minutes, since the tests actually wait for close times and deadlines.
// Note: Playground rejects test files containing the lowercase word "w-i-n-d-o-w", even in comments.

const SOL = web3.LAMPORTS_PER_SOL;
const CHAT_ID = -1001234567890; // Telegram group IDs are negative

const lamports = (sol: number) => Math.round(sol * SOL); // avoids float errors (0.3 * 1e9 = 300000000.00000006)

// Playground's test sandbox has no setTimeout: wait by polling the RPC instead.
async function sleep(s: number) {
  const end = Date.now() + s * 1000;
  while (Date.now() < end) await pg.connection.getSlot();
}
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

// Blockchain time (the program uses this, not your computer's clock).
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

// Opens the position (if needed) and bets, in a single transaction — like the bot will.
async function bet(
  market: web3.PublicKey,
  user: web3.Keypair | null, // null = Alice (Playground wallet)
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

// The public devnet RPC is load-balanced: a read right after a transaction can hit a node
// that has not seen it yet. So reads that must reflect a transaction are retried a few times.
async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean, label: string): Promise<T> {
  let v = await read();
  for (let i = 0; i < 20 && !ok(v); i++) {
    await sleep(1);
    v = await read();
  }
  assert(ok(v), label);
  return v;
}

const fetchMarket = (market: web3.PublicKey, ok: (m: any) => boolean, label: string) =>
  eventually(() => pg.program.account.market.fetch(market) as Promise<any>, ok, label);

const sameOutcome = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);

// Waits until `pk`'s balance has moved by ≈ `expectedSol` since `before` (tx fees tolerated).
const expectGain = (pk: web3.PublicKey, before: number, expectedSol: number, label: string) =>
  eventually(
    () => balance(pk),
    (now) => Math.abs(now - before - lamports(expectedSol)) < lamports(0.002),
    `${label}: expected a change of ≈ ${expectedSol} SOL`
  );

describe("Fredict", () => {
  const bob = web3.Keypair.generate();
  const carol = web3.Keypair.generate();

  it("funds Bob and Carol", async function () {
    this.timeout(60_000);
    await fund(bob.publicKey, 0.5);
    await fund(carol.publicKey, 0.3);
  });

  it("scenario 1: no dispute, YES wins", async function () {
    this.timeout(300_000);
    const { market, closeTs } = await createMarket(Date.now(), "Will Lucas pass his semester?", 25, 15, 20, 0.05);

    await bet(market, null, "yes", 0.1); // Alice: 0.1 YES
    await bet(market, bob, "no", 0.3); // Bob: 0.3 NO

    await fetchMarket(
      market,
      (m) => m.yesTotal.toNumber() === lamports(0.1) && m.noTotal.toNumber() === lamports(0.3),
      "YES total = 0.1 SOL and NO total = 0.3 SOL"
    );

    // Betting after the close time must fail.
    await waitUntil(closeTs);
    let failed = false;
    try { await bet(market, bob, "no", 0.01); } catch { failed = true; }
    assert(failed, "a bet after the close time should have been rejected");

    // The AI agent (here Alice) proposes YES, nobody disputes.
    await pg.program.methods.propose({ yes: {} } as any)
      .accounts({ market, proposer: pg.wallet.publicKey, systemProgram: web3.SystemProgram.programId })
      .rpc();
    let m = await fetchMarket(market, (m) => m.proposed !== null, "the proposal is recorded");
    await waitUntil(m.proposalTs.toNumber() + m.disputeWindow.toNumber());
    await pg.program.methods.finalize().accounts({ market }).rpc();
    await fetchMarket(market, (m) => sameOutcome(m.finalOutcome, { yes: {} }), "final outcome = YES");

    // Alice takes the whole pool (0.4 SOL) plus her bond (0.05 SOL).
    const before = await balance(pg.wallet.publicKey);
    await pg.program.methods.claim()
      .accounts({ market, position: positionPda(market, pg.wallet.publicKey), user: pg.wallet.publicKey })
      .rpc();
    await pg.program.methods.claimBond().accounts({ market, user: pg.wallet.publicKey }).rpc();
    await expectGain(pg.wallet.publicKey, before, 0.45, "Alice's winnings");

    // Bob lost: his claim pays nothing, but it marks his position as claimed.
    await pg.program.methods.claim()
      .accounts({ market, position: positionPda(market, bob.publicKey), user: bob.publicKey })
      .signers([bob]).rpc();
    await eventually(
      () => pg.program.account.position.fetch(positionPda(market, bob.publicKey)) as Promise<any>,
      (p) => p.claimed === true,
      "Bob's position is marked as claimed"
    );
    console.log("✅ Scenario 1 OK — market", market.toBase58());
  });

  it("scenario 2: wrong proposal, dispute, the vote says NO", async function () {
    this.timeout(300_000);
    const { market, closeTs } = await createMarket(Date.now(), "Will it snow in Paris on Saturday?", 30, 20, 30, 0.02);

    await bet(market, null, "yes", 0.1); // Alice YES
    await bet(market, bob, "no", 0.1); // Bob NO
    await bet(market, carol, "no", 0.1); // Carol NO

    await waitUntil(closeTs);
    // Alice proposes YES (wrongly)…
    await pg.program.methods.propose({ yes: {} } as any)
      .accounts({ market, proposer: pg.wallet.publicKey, systemProgram: web3.SystemProgram.programId })
      .rpc();
    // …Bob disputes by posting the same bond.
    await pg.program.methods.dispute()
      .accounts({ market, position: positionPda(market, bob.publicKey), disputer: bob.publicKey, systemProgram: web3.SystemProgram.programId })
      .signers([bob]).rpc();

    // Vote: Alice YES, Bob NO, Carol NO.
    const vote = (user: web3.Keypair | null, side: string) => {
      const pk = user ? user.publicKey : pg.wallet.publicKey;
      return pg.program.methods.vote({ [side]: {} } as any)
        .accounts({ market, position: positionPda(market, pk), user: pk })
        .signers(user ? [user] : []).rpc();
    };
    await vote(null, "yes");
    await vote(bob, "no");
    await vote(carol, "no");

    // Voting twice must fail.
    let failed = false;
    try { await vote(carol, "no"); } catch { failed = true; }
    assert(failed, "a double vote should have been rejected");

    let m = await fetchMarket(market, (m) => m.votes[0] === 1 && m.votes[1] === 2, "votes = 1 YES, 2 NO");
    await waitUntil(m.voteEnd.toNumber());
    await pg.program.methods.finalize().accounts({ market }).rpc();

    m = await fetchMarket(market, (m) => sameOutcome(m.finalOutcome, { no: {} }), "final outcome = NO");
    assert(m.bondWinner.equals(bob.publicKey), "Bob wins the bonds");

    // Bob: 0.15 winnings + 0.04 bonds. Carol: 0.15.
    const bobBefore = await balance(bob.publicKey);
    await pg.program.methods.claim()
      .accounts({ market, position: positionPda(market, bob.publicKey), user: bob.publicKey })
      .signers([bob]).rpc();
    await pg.program.methods.claimBond().accounts({ market, user: bob.publicKey }).signers([bob]).rpc();
    await expectGain(bob.publicKey, bobBefore, 0.19, "Bob's winnings");

    const carolBefore = await balance(carol.publicKey);
    await pg.program.methods.claim()
      .accounts({ market, position: positionPda(market, carol.publicKey), user: carol.publicKey })
      .signers([carol]).rpc();
    await expectGain(carol.publicKey, carolBefore, 0.15, "Carol's winnings");

    // Alice cannot claim the bonds.
    failed = false;
    try { await pg.program.methods.claimBond().accounts({ market, user: pg.wallet.publicKey }).rpc(); } catch { failed = true; }
    assert(failed, "Alice should not have been able to claim the bonds");
    console.log("✅ Scenario 2 OK — market", market.toBase58());
  });
});
