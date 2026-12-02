// Fredict — prediction markets between friends, on Solana (devnet, bets in SOL).
//
// Market lifecycle:
//   Open ──(close time)──▶ propose ──▶ Proposed ──(dispute window elapsed)──▶ finalize ──▶ Resolved
//                                         │
//                                         └─ dispute ──▶ Disputed ──(bettors vote, vote ends)──▶ finalize ──▶ Resolved
//
// Staked SOL is held directly in the `Market` account (a PDA owned by this program).
// The bot never holds funds: only this program can move them, following the rules below.

use anchor_lang::prelude::*;
use anchor_lang::system_program;

// Solana Playground replaces this ID automatically on the first build.
declare_id!("11111111111111111111111111111111");

pub const MAX_QUESTION_LEN: usize = 200;
/// Minimum bet: 0.001 SOL.
pub const MIN_BET: u64 = 1_000_000;

#[program]
pub mod fredict {
    use super::*;

    /// Creates a market for a Telegram group (`chat_id`). `market_id` is chosen by the bot
    /// (per-group counter) and, together with `chat_id`, derives the market address.
    pub fn create_market(
        ctx: Context<CreateMarket>,
        chat_id: i64,
        market_id: u64,
        question: String,
        close_ts: i64,
        dispute_window: i64,
        vote_window: i64,
        bond: u64,
    ) -> Result<()> {
        require!(!question.is_empty(), FredictError::EmptyQuestion);
        require!(question.len() <= MAX_QUESTION_LEN, FredictError::QuestionTooLong);
        let now = Clock::get()?.unix_timestamp;
        require!(close_ts > now, FredictError::CloseInPast);
        require!(dispute_window > 0 && vote_window > 0, FredictError::InvalidWindow);

        let m = &mut ctx.accounts.market;
        m.creator = ctx.accounts.creator.key();
        m.chat_id = chat_id;
        m.market_id = market_id;
        m.question = question;
        m.close_ts = close_ts;
        m.dispute_window = dispute_window;
        m.vote_window = vote_window;
        m.bond = bond;
        m.state = MarketState::Open;
        m.yes_total = 0;
        m.no_total = 0;
        m.proposed = None;
        m.proposer = Pubkey::default();
        m.proposal_ts = 0;
        m.disputer = Pubkey::default();
        m.vote_end = 0;
        m.votes = [0; 3];
        m.final_outcome = None;
        m.bond_winner = Pubkey::default();
        m.bond_payout = 0;
        Ok(())
    }

    /// Creates a bettor's (empty) position on a market. The bot sends it in the same
    /// transaction as that user's first `place_bet`.
    pub fn open_position(ctx: Context<OpenPosition>) -> Result<()> {
        let p = &mut ctx.accounts.position;
        p.market = ctx.accounts.market.key();
        p.owner = ctx.accounts.user.key();
        p.yes_amount = 0;
        p.no_amount = 0;
        p.voted = false;
        p.claimed = false;
        Ok(())
    }

    /// Bets `amount` lamports on YES or NO.
    pub fn place_bet(ctx: Context<PlaceBet>, side: Outcome, amount: u64) -> Result<()> {
        require!(side != Outcome::Invalid, FredictError::InvalidSide);
        require!(amount >= MIN_BET, FredictError::BetTooSmall);
        let now = Clock::get()?.unix_timestamp;
        {
            let m = &ctx.accounts.market;
            require!(m.state == MarketState::Open, FredictError::WrongState);
            require!(now < m.close_ts, FredictError::MarketClosed);
        }

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                system_program::Transfer {
                    from: ctx.accounts.user.to_account_info(),
                    to: ctx.accounts.market.to_account_info(),
                },
            ),
            amount,
        )?;

        let m = &mut ctx.accounts.market;
        let p = &mut ctx.accounts.position;
        match side {
            Outcome::Yes => {
                m.yes_total = m.yes_total.checked_add(amount).ok_or(FredictError::Overflow)?;
                p.yes_amount = p.yes_amount.checked_add(amount).ok_or(FredictError::Overflow)?;
            }
            Outcome::No => {
                m.no_total = m.no_total.checked_add(amount).ok_or(FredictError::Overflow)?;
                p.no_amount = p.no_amount.checked_add(amount).ok_or(FredictError::Overflow)?;
            }
            Outcome::Invalid => unreachable!(),
        }
        Ok(())
    }

    /// After the close time, anyone (in practice: the bot's AI agent, or the creator)
    /// proposes an outcome by posting the `bond`.
    pub fn propose(ctx: Context<Propose>, outcome: Outcome) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let bond = {
            let m = &ctx.accounts.market;
            require!(m.state == MarketState::Open, FredictError::WrongState);
            require!(now >= m.close_ts, FredictError::MarketStillOpen);
            m.bond
        };
        deposit_bond(
            &ctx.accounts.proposer,
            &ctx.accounts.market.to_account_info(),
            &ctx.accounts.system_program,
            bond,
        )?;

        let m = &mut ctx.accounts.market;
        m.state = MarketState::Proposed;
        m.proposed = Some(outcome);
        m.proposer = ctx.accounts.proposer.key();
        m.proposal_ts = now;
        Ok(())
    }

    /// A bettor disputes the proposal during the dispute window by posting the same bond.
    /// This opens a vote among bettors.
    pub fn dispute(ctx: Context<Dispute>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let bond = {
            let m = &ctx.accounts.market;
            require!(m.state == MarketState::Proposed, FredictError::WrongState);
            require!(now < m.proposal_ts + m.dispute_window, FredictError::DisputeWindowOver);
            let p = &ctx.accounts.position;
            require!(p.yes_amount + p.no_amount > 0, FredictError::NotABettor);
            m.bond
        };
        deposit_bond(
            &ctx.accounts.disputer,
            &ctx.accounts.market.to_account_info(),
            &ctx.accounts.system_program,
            bond,
        )?;

        let m = &mut ctx.accounts.market;
        m.state = MarketState::Disputed;
        m.disputer = ctx.accounts.disputer.key();
        m.vote_end = now + m.vote_window;
        Ok(())
    }

    /// During a dispute, each bettor votes once (one person = one vote,
    /// so a big stake alone cannot force the outcome).
    pub fn vote(ctx: Context<Vote>, outcome: Outcome) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        let p = &mut ctx.accounts.position;
        require!(m.state == MarketState::Disputed, FredictError::WrongState);
        require!(now < m.vote_end, FredictError::VoteOver);
        require!(p.yes_amount + p.no_amount > 0, FredictError::NotABettor);
        require!(!p.voted, FredictError::AlreadyVoted);

        let i = outcome as usize;
        m.votes[i] = m.votes[i].checked_add(1).ok_or(FredictError::Overflow)?;
        p.voted = true;
        Ok(())
    }

    /// Settles the market once the dispute window (or the vote) is over.
    /// Anyone can call it (the bot does it automatically).
    pub fn finalize(ctx: Context<Finalize>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        let proposed = m.proposed.ok_or(FredictError::WrongState)?;
        let state = m.state;

        let mut outcome = match state {
            MarketState::Proposed => {
                require!(now >= m.proposal_ts + m.dispute_window, FredictError::DisputeWindowOpen);
                m.bond_winner = m.proposer;
                m.bond_payout = m.bond;
                proposed
            }
            MarketState::Disputed => {
                require!(now >= m.vote_end, FredictError::VoteStillOpen);
                let result = majority(&m.votes, proposed);
                // Whoever was right takes both bonds.
                m.bond_winner = if result == proposed { m.proposer } else { m.disputer };
                m.bond_payout = m.bond.checked_mul(2).ok_or(FredictError::Overflow)?;
                result
            }
            _ => return err!(FredictError::WrongState),
        };

        // If nobody bet on the winning side, everyone is refunded.
        if (outcome == Outcome::Yes && m.yes_total == 0) || (outcome == Outcome::No && m.no_total == 0) {
            outcome = Outcome::Invalid;
        }

        m.final_outcome = Some(outcome);
        m.state = MarketState::Resolved;
        Ok(())
    }

    /// The bettor collects their winnings (or a refund if the market is invalid).
    /// Payout = winning stake × total pool ÷ winning side total (parimutuel, no fees).
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let payout = {
            let m = &ctx.accounts.market;
            let p = &ctx.accounts.position;
            require!(m.state == MarketState::Resolved, FredictError::WrongState);
            require!(!p.claimed, FredictError::AlreadyClaimed);
            let pool = (m.yes_total as u128) + (m.no_total as u128);
            let amount = match m.final_outcome.ok_or(FredictError::WrongState)? {
                Outcome::Invalid => (p.yes_amount as u128) + (p.no_amount as u128),
                Outcome::Yes => (p.yes_amount as u128) * pool / (m.yes_total as u128),
                Outcome::No => (p.no_amount as u128) * pool / (m.no_total as u128),
            };
            u64::try_from(amount).map_err(|_| FredictError::Overflow)?
        };

        ctx.accounts.position.claimed = true;
        if payout > 0 {
            pay_out(
                &ctx.accounts.market.to_account_info(),
                &ctx.accounts.user.to_account_info(),
                payout,
            )?;
        }
        Ok(())
    }

    /// The bond winner (the proposer, or the disputer if they were right) collects the bonds.
    pub fn claim_bond(ctx: Context<ClaimBond>) -> Result<()> {
        let payout = {
            let m = &ctx.accounts.market;
            require!(m.state == MarketState::Resolved, FredictError::WrongState);
            require_keys_eq!(m.bond_winner, ctx.accounts.user.key(), FredictError::NotBondWinner);
            require!(m.bond_payout > 0, FredictError::AlreadyClaimed);
            m.bond_payout
        };
        ctx.accounts.market.bond_payout = 0;
        pay_out(
            &ctx.accounts.market.to_account_info(),
            &ctx.accounts.user.to_account_info(),
            payout,
        )
    }
}

// ───────────────────────────── Helpers ─────────────────────────────

/// Majority outcome of the vote. On a tie (or with no votes), the proposal stands.
fn majority(votes: &[u32; 3], proposed: Outcome) -> Outcome {
    let all = [Outcome::Yes, Outcome::No, Outcome::Invalid];
    let max = *votes.iter().max().unwrap();
    let leaders: Vec<Outcome> = all.into_iter().filter(|o| votes[*o as usize] == max).collect();
    if leaders.len() == 1 {
        leaders[0]
    } else {
        proposed
    }
}

fn deposit_bond<'info>(
    from: &Signer<'info>,
    market: &AccountInfo<'info>,
    system_program: &Program<'info, System>,
    bond: u64,
) -> Result<()> {
    if bond == 0 {
        return Ok(());
    }
    system_program::transfer(
        CpiContext::new(
            system_program.to_account_info(),
            system_program::Transfer {
                from: from.to_account_info(),
                to: market.clone(),
            },
        ),
        bond,
    )
}

/// Debits the market account (owned by the program) and credits the recipient.
fn pay_out(from: &AccountInfo, to: &AccountInfo, amount: u64) -> Result<()> {
    let new_from = from.lamports().checked_sub(amount).ok_or(FredictError::Overflow)?;
    let new_to = to.lamports().checked_add(amount).ok_or(FredictError::Overflow)?;
    **from.try_borrow_mut_lamports()? = new_from;
    **to.try_borrow_mut_lamports()? = new_to;
    Ok(())
}

// ───────────────────────────── Accounts ─────────────────────────────

#[derive(Accounts)]
#[instruction(chat_id: i64, market_id: u64)]
pub struct CreateMarket<'info> {
    #[account(
        init,
        payer = creator,
        space = 8 + Market::INIT_SPACE,
        seeds = [b"market", chat_id.to_le_bytes().as_ref(), market_id.to_le_bytes().as_ref()],
        bump
    )]
    pub market: Account<'info, Market>,
    #[account(mut)]
    pub creator: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OpenPosition<'info> {
    pub market: Account<'info, Market>,
    #[account(
        init,
        payer = user,
        space = 8 + Position::INIT_SPACE,
        seeds = [b"position", market.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    #[account(mut)]
    pub user: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PlaceBet<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(
        mut,
        seeds = [b"position", market.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    #[account(mut)]
    pub user: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Propose<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(mut)]
    pub proposer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Dispute<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(
        seeds = [b"position", market.key().as_ref(), disputer.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    #[account(mut)]
    pub disputer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Vote<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(
        mut,
        seeds = [b"position", market.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    pub user: Signer<'info>,
}

#[derive(Accounts)]
pub struct Finalize<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(
        mut,
        seeds = [b"position", market.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    #[account(mut)]
    pub user: Signer<'info>,
}

#[derive(Accounts)]
pub struct ClaimBond<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(mut)]
    pub user: Signer<'info>,
}

// ───────────────────────────── Data ─────────────────────────────

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub creator: Pubkey,
    pub chat_id: i64,
    pub market_id: u64,
    #[max_len(200)]
    pub question: String,
    pub close_ts: i64,
    pub dispute_window: i64,
    pub vote_window: i64,
    pub bond: u64,
    pub state: MarketState,
    pub yes_total: u64,
    pub no_total: u64,
    pub proposed: Option<Outcome>,
    pub proposer: Pubkey,
    pub proposal_ts: i64,
    pub disputer: Pubkey,
    pub vote_end: i64,
    /// Votes for [YES, NO, INVALID].
    pub votes: [u32; 3],
    pub final_outcome: Option<Outcome>,
    pub bond_winner: Pubkey,
    pub bond_payout: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub yes_amount: u64,
    pub no_amount: u64,
    pub voted: bool,
    pub claimed: bool,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum MarketState {
    Open,
    Proposed,
    Disputed,
    Resolved,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum Outcome {
    Yes,
    No,
    Invalid,
}

#[error_code]
pub enum FredictError {
    #[msg("The question is empty")]
    EmptyQuestion,
    #[msg("The question is longer than 200 characters")]
    QuestionTooLong,
    #[msg("The close time is already in the past")]
    CloseInPast,
    #[msg("Windows must be positive")]
    InvalidWindow,
    #[msg("You can only bet on YES or NO")]
    InvalidSide,
    #[msg("Bet too small (minimum 0.001 SOL)")]
    BetTooSmall,
    #[msg("Action not allowed in the market's current state")]
    WrongState,
    #[msg("The market is closed for betting")]
    MarketClosed,
    #[msg("The market is still open")]
    MarketStillOpen,
    #[msg("The dispute window is over")]
    DisputeWindowOver,
    #[msg("The dispute window is not over yet")]
    DisputeWindowOpen,
    #[msg("Only bettors can dispute or vote")]
    NotABettor,
    #[msg("The vote is over")]
    VoteOver,
    #[msg("The vote is not over yet")]
    VoteStillOpen,
    #[msg("Already voted")]
    AlreadyVoted,
    #[msg("Already claimed")]
    AlreadyClaimed,
    #[msg("You are not the bond winner")]
    NotBondWinner,
    #[msg("Arithmetic overflow")]
    Overflow,
}
