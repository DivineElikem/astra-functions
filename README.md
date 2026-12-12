# Astra Pay: Cloud Functions Backend

**The server side of Astra Pay, a mobile wallet for Ghana.** Users top up with mobile money or card through Paystack, send money to other users instantly, and withdraw to their mobile money account.

![Node.js](https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white)
![Firebase](https://img.shields.io/badge/Cloud_Functions-FFCA28?logo=firebase&logoColor=black)
![Express](https://img.shields.io/badge/Express-000000?logo=express)
![Paystack](https://img.shields.io/badge/Paystack-00C3F7)

---

## How money moves

```mermaid
flowchart LR
    U[Astra Pay app] -- pays --> P[Paystack checkout]
    P -- signed webhook --> D[/depositWebhook/]
    D -- credit once per reference --> W[(Firestore<br/>profiles.walletBalance)]
    U -- ID token --> T[/transferFunds/]
    T -- atomic debit + credit --> W
    U -- ID token --> X[/withdrawfunds/]
    X -- debit first --> W
    X -- Paystack transfer --> M[Mobile money]
```

Wallet balances live in Firestore, but **only these functions can change them.** The security rules stop the app from writing a balance or a transaction record directly.

## Security model

| Threat | Protection |
|---|---|
| Fake "payment received" calls | Every webhook must carry a valid `x-paystack-signature` (HMAC-SHA512 of the raw body with your Paystack secret). Anything else gets a 401. |
| Paystack retrying a webhook | Each deposit is stored under its Paystack `reference` inside a transaction, so a retry can't credit the wallet twice. |
| Spending someone else's money | Transfer and withdraw require a Firebase **ID token**. The wallet that gets debited is always the signed-in user's, never an ID sent in the request. |
| Withdrawing more than you have | The balance is checked and debited atomically **before** the payout. If Paystack refuses the payout, the wallet is refunded. If the outcome is unknown (timeout), the withdrawal is flagged `needs_review` instead of refunded, so it can't pay out twice. |
| Editing balances from the app | [`firestore.rules`](firestore.rules): users can read only their own profile, transactions, deposits and withdrawals, and can't change `walletBalance` at all. |

## API

All endpoints are under the `api` function. Transfer and withdraw need `Authorization: Bearer <Firebase ID token>`.

| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/depositWebhook` | Paystack event | Set this URL as the webhook in the Paystack dashboard. Put `metadata.userId` on the checkout to say which wallet to credit. |
| POST | `/transferFunds` | `{ "recipient_id": "<uid>", "amount": 25.5, "description": "Lunch" }` | Atomic wallet-to-wallet transfer |
| POST | `/withdrawfunds` | `{ "phone": "0241234567", "network": "MTN", "amount": 50 }` | `network` is Paystack's mobile money bank code (`MTN`, `VOD`, `ATL`) |

Amounts are in GHS, with up to 2 decimal places.

### Calling it from the app

```js
const idToken = await firebase.auth().currentUser.getIdToken();
await fetch(`${API_URL}/transferFunds`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
  body: JSON.stringify({ recipient_id, amount }),
});
```

Queries on `transactions` must filter by `sender_id == uid` or `recipient_id == uid` (and by `userId == uid` on `deposits` and `withdrawals`). Otherwise the security rules reject them.

## Setup

```bash
cd functions
npm install
cp .env.example .env          # local testing only
```

Run locally with the emulators:

```bash
firebase emulators:start --only functions,firestore,auth
```

Deploy:

```bash
firebase deploy --only functions,firestore:rules
```

In production, set `PAYSTACK_SECRET`, `PAYSTACK_URL` and `MNOTIFY_API_KEY` as function secrets or environment variables. Don't commit them.

## Author

**Ackah Divine Elikem**: AI/ML and embedded systems engineer, KNUST · [GitHub](https://github.com/DivineElikem)
