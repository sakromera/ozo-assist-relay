# OzO Assist Relay

Your own private relay for the **OzO Assist** phone remote on a BYD DiLink 5 car. With it, your phone can reach the car over 4G/5G, and it still shows the car's last state while the car sleeps.

OzO Assist already uses OzO's shared relay by default. Deploy this one if you'd rather the car's data passes only through your own Cloudflare account. It fits in Cloudflare's free plan.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sakromera/ozo-assist-relay)

## Set up

1. Tap **Deploy to Cloudflare** above. Sign in to GitHub and Cloudflare and authorize Cloudflare to create and deploy a copy from your GitHub account.
2. Keep the suggested names and tap **Create and deploy**. If Cloudflare asks for a `workers.dev` subdomain, pick any name.
3. When it's done, copy your relay's address. It looks like `https://ozo-assist-relay.<your-name>.workers.dev`. Opening it should say **Relay is running**.
4. In the car, open **OzO Assist → Settings → Phone → Use it from anywhere**, choose **My own relay**, type the address and tap **Save**.
5. Turn on **Phone remote**, choose **Anywhere**, and scan the pairing code with your phone.

## Privacy

- The relay stores a hash of your phones' sign-in code. It caches the car's latest status, which can include parked location, so you can see it while the car sleeps. Live sign-ins and commands also pass through the relay.
- The car checks the sign-in code itself on every command.
- **Sign out all phones** in the car issues fresh pairing credentials and requests that the old cached data be cleared.

This repository is a copy of `ozo-assist/relay` from the OzO Assist sources and is updated from there.
