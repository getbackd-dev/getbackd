// "Pay with wallet": for a supporter whose wallet is right in the browser (any wallet that follows
// the Wallet Standard, such as Phantom, Solflare or Backpack, as an extension on a computer or in a
// wallet's own browser on a phone). Backd builds an UNSIGNED transfer from the supporter's wallet
// straight to the developer's wallet, with the payment's reference on it. The supporter's wallet
// shows it, signs it and sends it. Backd never sees a key and the money never passes through Backd:
// this is the same transfer the Solana Pay link describes.
import {
  address, isAddress, AccountRole, pipe, createTransactionMessage, createNoopSigner,
  setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions, setTransactionMessageComputeUnitLimit, setTransactionMessageComputeUnitPrice,
  compileTransaction, getBase64EncodedWireTransaction, getBase58Decoder,
} from '@solana/kit';
import { getTransferCheckedInstruction, getCreateAssociatedTokenIdempotentInstruction } from '@solana-program/token';
import { chain, USDC_MINT, USDC_DECIMALS, NETWORK, usdcAccountOf } from './solana.mjs';
import { AccessError } from './access.mjs';
import { refuseSanctioned } from './sanctions.mjs';

// SOL the supporter's wallet must hold before Backd builds the payment. The fee itself is tiny (5,000
// lamports plus at most 80,000 of priority fee, see below), but Solana won't let a fee payer drop
// below the rent-exempt minimum of an empty wallet (890,880 lamports) unless it goes to exactly 0. So
// the real floor is about 0.001 SOL. Only when the developer's USDC account doesn't exist yet does the
// supporter also pay its rent (2,039,280 lamports), once per developer: then about 0.0031 SOL.
// These are the long-standing rent figures, so they are a safe upper bound: devnet already answers
// lower ones (329,600 and 754,475 lamports on 2026-12-07), so the bar never sits below what a payment needs.
export const SOL_NEEDED = 1_000_000n;                // ~0.001 SOL: rent-exempt minimum + fee, with margin
export const SOL_NEEDED_NEW_ACCOUNT = 3_100_000n;    // ~0.0031 SOL: the above + the developer's USDC account
// Paying the app from the wallet its payments go to: the USDC would go out and straight back in, so it
// can never count as support. Said plainly instead of a confusing balance or SOL message.
export const OWN_WALLET = 'This is the wallet this app\'s payments go to, so it can\'t support the app. Pay from a different wallet or account.';
export const ownWallet = () => new AccessError('own_wallet', OWN_WALLET);
export const NOT_ENOUGH_SOL = 'This wallet needs a little SOL for the network fee (less than a cent). Swap $2 of USDC to SOL in your wallet, then try again.';

// Priority fee, so the payment isn't dropped when the network is busy. The transaction asks for a
// fixed compute budget (a USDC transfer plus, at most, creating the developer's USDC account uses
// well under it), and offers a price per compute unit based on what recent transactions touching the
// same accounts paid, kept between a small floor and a cap. At the cap the extra fee is
// 40,000 x 2,000,000 / 1,000,000 = 80,000 lamports (0.00008 SOL, about 1 US cent).
// Many wallets set their own fee anyway; this is the starting point.
export const COMPUTE_UNIT_LIMIT = 40_000;   // measured on devnet: 4,917 units, 13,998 when it also creates the USDC account
export const PRIORITY_FEE_FLOOR = 50_000;      // micro-lamports per compute unit (0.000002 SOL in all)
export const PRIORITY_FEE_CAP = 2_000_000;
export function pickPriorityFee(recent) {
  const paid = (recent ?? []).filter(f => Number.isFinite(f) && f > 0).sort((a, b) => a - b);
  const p75 = paid.length ? paid[Math.min(paid.length - 1, Math.floor(paid.length * 0.75))] : 0;
  return Math.min(PRIORITY_FEE_CAP, Math.max(PRIORITY_FEE_FLOOR, Math.round(p75)));
}

export async function buildPayTx(req, account) {
  const raw = String(account ?? '').trim();
  if (!isAddress(raw)) throw new AccessError('bad_wallet', 'Could not read your wallet address');
  if (!req.amountAsked) throw new AccessError('no_amount', 'Pick an amount first');
  const payer = address(raw), recipient = address(req.recipient);
  if (payer === recipient) throw ownWallet();
  await refuseSanctioned(payer); // same list as developers' wallets (src/sanctions.mjs): Backd builds no payment from a listed wallet
  const [from, to] = await Promise.all([usdcAccountOf(payer), usdcAccountOf(recipient)]);
  const units = BigInt(Math.round(req.amountAsked * 10 ** USDC_DECIMALS));

  const [sol, usdc, toOwner, fees, { blockhash, lastValidBlockHeight }] = await Promise.all([
    chain.solBalance(payer),
    chain.tokenBalance(from),
    chain.accountOwner(to).catch(() => null), // null: the developer's USDC account must be created (unknown counts as missing)
    chain.recentPriorityFees([from, to]).catch(() => []),
    chain.latestBlockhash(),
  ]);
  if (usdc < units) throw new AccessError('not_enough_usdc', `Your wallet has ${Number(usdc) / 1e6} USDC on this network. You need ${req.amountAsked}.`);
  if (sol < (toOwner ? SOL_NEEDED : SOL_NEEDED_NEW_ACCOUNT)) throw new AccessError('not_enough_sol', NOT_ENOUGH_SOL);

  const signer = createNoopSigner(payer); // marks the supporter as the signer; Backd can't sign for them
  const transfer = getTransferCheckedInstruction({ source: from, mint: USDC_MINT, destination: to, authority: signer, amount: units, decimals: USDC_DECIMALS });
  // Solana Pay reference: an extra read-only account on the transfer, so Backd can find this payment
  const withReference = { ...transfer, accounts: [...transfer.accounts, { address: address(req.reference), role: AccountRole.READONLY }] };
  const priorityFee = pickPriorityFee(fees);
  const message = pipe(
    createTransactionMessage({ version: 'legacy' }), // the format every wallet accepts
    m => setTransactionMessageFeePayerSigner(signer, m),
    m => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight }, m),
    m => setTransactionMessageComputeUnitLimit(COMPUTE_UNIT_LIMIT, m),
    m => setTransactionMessageComputeUnitPrice(BigInt(priorityFee), m),
    m => appendTransactionMessageInstructions([
      getCreateAssociatedTokenIdempotentInstruction({ payer: signer, ata: to, owner: recipient, mint: USDC_MINT }),
      withReference,
    ], m),
  );
  const tx = compileTransaction(message);
  return {
    transaction: getBase64EncodedWireTransaction(tx),        // for Wallet Standard wallets (unsigned)
    message: getBase58Decoder().decode(tx.messageBytes),       // for Phantom's older request() API
    chain: NETWORK.chain, priorityFee,
  };
}
