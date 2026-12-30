# OzO Assist Relay

Your own private relay for the **OzO Assist** phone remote on a BYD DiLink 5 car. With it, your phone can reach the car over 4G/5G, and it still shows the car's last state while the car sleeps. It also sends notifications to your phone, for example when you leave a window open.

OzO Assist already uses OzO's shared relay by default. Deploy this one if you'd rather depend on nobody else: it runs in your own Cloudflare account and fits in the free plan.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sakromera/ozo-assist-relay)

## Set up

1. Tap **Deploy to Cloudflare** above. Sign in to GitHub and Cloudflare and authorize Cloudflare to create and deploy a copy from your GitHub account.
2. Keep the suggested names and tap **Create and deploy**. If Cloudflare asks for a `workers.dev` subdomain, pick any name.
3. When it's done, copy your relay's address. It looks like `https://ozo-assist-relay.<your-name>.workers.dev`. Opening it should say **Relay is running**.
4. In the car, open **OzO Assist → Settings → Phone → Use it from anywhere**, choose **My own relay**, type the address and tap **Save**.
5. Turn on **Phone remote**, choose **Anywhere**, and scan the pairing code with your phone.

## Update

The page on your phone comes from your relay, so it only changes when you renew the relay. Do that when the notes of a new OzO Assist version say so, or when the app says that your relay is too old: delete the Worker in your Cloudflare dashboard and the copy in your GitHub account, then [set it up](#set-up) again. With the same names it keeps its address, and your phones stay connected.

## Privacy

- From OzO Assist 1.3.0 on, car and phone encrypt everything with a key from the code on the car's screen. The relay never gets that key, so it can neither read what passes through nor give commands. Older versions still work, but the relay could read their messages.
- The relay keeps the car's last status, which can include where it is parked, so that you can see it while the car sleeps. It also keeps a planned climate start, a place that you sent to the sleeping car, how often it was used today, and hashes of the sign-ins. With notifications on, it keeps your phone's address for them, and sends them through Apple, Google, Microsoft or Mozilla. None of them can read what they say.
- **Sign out all phones** in the car deletes all of it. So do 30 days without the car. To change that number, edit `KEEP_DAYS` in `wrangler.toml`.
- The relay also delivers the page on your phone. Turn on two-factor sign-in for your Cloudflare account, so that nobody else can change it.

This repository is a copy of `ozo-assist/relay` from the OzO Assist sources and is updated from there.
