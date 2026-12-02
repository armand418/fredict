// Fredict — marchés prédictifs entre amis, sur Solana (devnet, mises en SOL).
//
// Cycle de vie d'un marché :
//   Open ──(date de fin)──▶ propose ──▶ Proposed ──(délai de contestation écoulé)──▶ finalize ──▶ Resolved
//                                          │
//                                          └─ dispute ──▶ Disputed ──(vote des parieurs, fin du vote)──▶ finalize ──▶ Resolved
//
// Les SOL misés sont stockés directement dans le compte `Market` (un PDA appartenant au programme).
// Le bot ne détient jamais les fonds : seul ce programme peut les déplacer, selon les règles ci-dessous.

use anchor_lang::prelude::*;
use anchor_lang::system_program;

// Solana Playground remplace automatiquement cet identifiant au premier build.
declare_id!("11111111111111111111111111111111");

pub const MAX_QUESTION_LEN: usize = 200;
/// Mise minimale : 0,001 SOL.
pub const MIN_BET: u64 = 1_000_000;

#[program]
pub mod fredict {
    use super::*;

    /// Crée un marché pour un groupe Telegram (`chat_id`). `market_id` est choisi par le bot
    /// (compteur par groupe) et sert, avec `chat_id`, à dériver l'adresse du marché.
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

    /// Crée la position (vide) d'un parieur sur un marché. Le bot l'envoie dans la même
    /// transaction que le premier `place_bet` de cet utilisateur.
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

    /// Mise `amount` lamports sur OUI ou NON.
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

    /// Après la date de fin, n'importe qui (en pratique : l'agent IA du bot, ou le créateur)
    /// propose un résultat en déposant la caution `bond`.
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

    /// Un parieur conteste la proposition pendant le délai de contestation, en déposant
    /// la même caution. Cela ouvre un vote entre parieurs.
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

    /// En cas de litige, chaque parieur vote une fois (une personne = une voix,
    /// pour qu'une grosse mise ne suffise pas à imposer le résultat).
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

    /// Clôture le marché une fois le délai de contestation (ou le vote) terminé.
    /// N'importe qui peut l'appeler (le bot le fait automatiquement).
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
                // Celui qui avait raison récupère les deux cautions.
                m.bond_winner = if result == proposed { m.proposer } else { m.disputer };
                m.bond_payout = m.bond.checked_mul(2).ok_or(FredictError::Overflow)?;
                result
            }
            _ => return err!(FredictError::WrongState),
        };

        // Si personne n'a misé sur le côté gagnant, on rembourse tout le monde.
        if (outcome == Outcome::Yes && m.yes_total == 0) || (outcome == Outcome::No && m.no_total == 0) {
            outcome = Outcome::Invalid;
        }

        m.final_outcome = Some(outcome);
        m.state = MarketState::Resolved;
        Ok(())
    }

    /// Le parieur récupère ses gains (ou son remboursement si le marché est invalide).
    /// Gain = sa mise gagnante × pot total ÷ total du côté gagnant (pari mutuel, sans frais).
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

    /// Le gagnant des cautions (proposeur, ou contestataire s'il a eu raison) les récupère.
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

// ───────────────────────────── Fonctions utilitaires ─────────────────────────────

/// Résultat majoritaire du vote. En cas d'égalité (ou d'absence de vote), la proposition est maintenue.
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

/// Débite le compte du marché (possédé par le programme) et crédite le destinataire.
fn pay_out(from: &AccountInfo, to: &AccountInfo, amount: u64) -> Result<()> {
    let new_from = from.lamports().checked_sub(amount).ok_or(FredictError::Overflow)?;
    let new_to = to.lamports().checked_add(amount).ok_or(FredictError::Overflow)?;
    **from.try_borrow_mut_lamports()? = new_from;
    **to.try_borrow_mut_lamports()? = new_to;
    Ok(())
}

// ───────────────────────────── Comptes ─────────────────────────────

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

// ───────────────────────────── Données ─────────────────────────────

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
    /// Voix pour [OUI, NON, INVALIDE].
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
    #[msg("La question est vide")]
    EmptyQuestion,
    #[msg("La question dépasse 200 caractères")]
    QuestionTooLong,
    #[msg("La date de fin est déjà passée")]
    CloseInPast,
    #[msg("Les délais doivent être positifs")]
    InvalidWindow,
    #[msg("On ne peut parier que sur OUI ou NON")]
    InvalidSide,
    #[msg("Mise trop petite (minimum 0,001 SOL)")]
    BetTooSmall,
    #[msg("Action impossible dans l'état actuel du marché")]
    WrongState,
    #[msg("Le marché est fermé aux paris")]
    MarketClosed,
    #[msg("Le marché est encore ouvert")]
    MarketStillOpen,
    #[msg("Le délai de contestation est terminé")]
    DisputeWindowOver,
    #[msg("Le délai de contestation n'est pas terminé")]
    DisputeWindowOpen,
    #[msg("Seuls les parieurs peuvent contester ou voter")]
    NotABettor,
    #[msg("Le vote est terminé")]
    VoteOver,
    #[msg("Le vote n'est pas terminé")]
    VoteStillOpen,
    #[msg("Déjà voté")]
    AlreadyVoted,
    #[msg("Déjà réclamé")]
    AlreadyClaimed,
    #[msg("Ce n'est pas vous qui avez gagné les cautions")]
    NotBondWinner,
    #[msg("Dépassement de capacité")]
    Overflow,
}
