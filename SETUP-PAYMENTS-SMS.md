# Turning on M-Pesa STK prompts, SMS and email

**Easiest way (no Vercel settings, no redeploy):** sign in as System Admin, open **Payments & SMS** (a tab in the System Developer area),
paste the details for M-Pesa / SMS / email, press **Save**, then **Test connection**. They are stored encrypted on the server and work at
once. A value saved there wins over a host setting of the same name. The host-settings method below still works too.

The app shows "M-Pesa isn't set up on the server yet" / "Sending isn't set up on the server yet" until these **server settings**
exist. They are not typed in the app: they go in the host (Vercel → your project → **Settings → Environment Variables**), for the
**Production** environment, then **Redeploy**. The app's message lists the names that are still missing.

The server also needs `MONGODB_URI` and `JWT_SECRET` (already needed for sign-in). Payments are recorded in the database, so the
temporary in-memory store cannot be used.

## 1. M-Pesa STK prompt (Safaricom Daraja)

1. Create an app at https://developer.safaricom.co.ke (My Apps → Add a new app, tick **Lipa Na M-Pesa Sandbox**).
   Copy the app's **Consumer Key** and **Consumer Secret**.
2. Add these in Vercel:

| Name | Value |
|---|---|
| `MPESA_ENV` | `sandbox` while testing, `production` when live |
| `MPESA_CONSUMER_KEY` | Consumer Key from the Daraja app |
| `MPESA_CONSUMER_SECRET` | Consumer Secret from the Daraja app |
| `MPESA_SHORTCODE` | Sandbox: `174379`. Live Paybill: your Paybill number. Live Till: your **Store/Head-office number** shown in the Daraja Go-Live form |
| `MPESA_PASSKEY` | Sandbox: the passkey shown on Daraja → APIs → M-Pesa Express → Simulate. Live: the passkey Safaricom emails you on Go-Live |
| `PUBLIC_URL` | Your site address with **https**, no slash at the end, e.g. `https://masms.yourschool.co.ke` |
| `MPESA_CALLBACK_SECRET` | A long random word made only of letters and numbers, e.g. `k8Jd92LmQp47XvTz0aRb`. Safaricom reports payments to `PUBLIC_URL/api/mpesa/callback/<this secret>` |

   Only if the school collects on a **Buy Goods Till** (not a Paybill) also add:

| Name | Value |
|---|---|
| `MPESA_TXN_TYPE` | `CustomerBuyGoodsOnline` |
| `MPESA_TILL` | The Till number customers pay to |

3. **Redeploy**, open the app → Messaging / Fees → pay by M-Pesa. In sandbox, use a Safaricom test number
   (Daraja → Simulate) because real phones receive no prompt from the sandbox.
4. Going live: apply for **Go Live** on the Daraja portal, then switch `MPESA_ENV=production` and replace the key, secret, shortcode and
   passkey with the live ones. The callback address must be reachable on the internet (a `vercel.app` or your own domain works).
5. Paybill/Till payments made *without* a prompt (parent pays by hand): sign in as System Admin and call
   `POST /api/mpesa/c2b/register` once. Set `MPESA_C2B_TENANT` to the school code that should receive them (default: the first school).

## 2. SMS (Africa's Talking)

| Name | Value |
|---|---|
| `AT_USERNAME` | Your Africa's Talking username (`sandbox` for testing) |
| `AT_API_KEY` | The API key from Africa's Talking → Settings → API Key |
| `AT_SENDER_ID` | Optional: your approved sender name, e.g. `MASMS`. Leave it out until Africa's Talking has approved it, or every text is refused |

For real phones: use your **live** app's username and API key (`sandbox` only shows texts in Africa's Talking's simulator) and keep the
account topped up. In the app, each school also needs SMS credits (below).

## School SMS credits and school M-Pesa accounts

System Developer > **School SMS & M-Pesa**:
- **Allocate**: type a number next to a school and press Allocate (a minus number takes SMS back). Balances are kept on the server.
  Schools that existed before this feature keep the balance they had (normally 250); new schools start at 0.
- Schools can **request** SMS (Communication > Buy SMS); you Approve once paid. A bundle paid by M-Pesa to your Paybill is added by itself.
- **M-Pesa for fees**: give each school its own Daraja Consumer Key, Secret, Passkey and Paybill / Till. Its fee prompts go there.
  A school without these cannot send fee prompts. **Payments & SMS** holds your own account (SMS purchases, and the "Main school").
  Press **Register for direct Paybill payments** if parents also pay by hand.

## 3. Email (any SMTP account)

| Name | Value |
|---|---|
| `SMTP_HOST` | Gmail: `smtp.gmail.com` |
| `SMTP_PORT` | `587` (or `465`) |
| `SMTP_USER` | The full email address |
| `SMTP_PASS` | Gmail: a 16-letter **App Password** (Google Account → Security → 2-Step Verification → App passwords), not the normal password |
| `SMTP_FROM` | Optional: `School Name <office@school.ac.ke>` |

## Checking it worked

Sign in, open Messaging: the warning disappears once every name above for that feature is present. If it still shows, it now lists
the exact names that are missing or wrong (for example `PUBLIC_URL (must start with https://)`).

## School email (each school's own address)
A school administrator (role Administrator or Super Admin, confirming their own MASMS password) opens **Communication > School Email**, chooses Gmail, Yahoo, Zoho, iCloud, Microsoft 365 or
"Other / own domain", enters the address and an app password, and presses **Check and connect**. The sign-in is tested
before anything is saved. The password is stored encrypted (key derived from `JWT_SECRET`; changing it means schools
connect again) and is never sent back to the app. Parents can receive on any provider.

- Outlook.com / Hotmail addresses cannot be used to send (Microsoft no longer accepts a password from apps).
- A school with no address connected keeps using the server's `SMTP_*` account, if set.
- Password-reset codes still go from the server's `SMTP_*` account.

## Automatic receipting of Paybill payments
Parents use the **admission number** as the account number. A receipt is posted and split across vote heads while a System Developer,
Super Admin, Administrator, Bursar or Accountant has the app open and online (checked every 30 seconds). Payments that name no learner stay
under Reconciliation. Register each Paybill once (**Register for direct Paybill payments**). On the main server account it runs only when
the device holds a single school.
