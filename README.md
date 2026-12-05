# Pulse

Pulse is a one-to-one chat app in plain HTML, CSS, and JavaScript. Accounts, profiles, and messages live in Supabase. Row Level Security keeps each conversation between its two participants.

## Configure Supabase

1. Create a project at [supabase.com/dashboard](https://supabase.com/dashboard).
2. Open **SQL Editor → New query**, paste the whole file `sql/schema.sql`, and run it.
3. Open **Authentication → Providers** and keep Email enabled.
4. For immediate local sign-in, turn off **Confirm email** under Authentication → Providers → Email. Leave it on if you want the confirmation message the app already shows.
5. Open **Authentication → URL Configuration**. Set Site URL to `http://localhost:3000` and add `http://localhost:3000` to the redirect URLs.
6. Open **Project Settings → API**. Copy the project URL and the `anon` public key (or the publishable key).
7. Paste them into `js/config.js`:

```js
export const SUPABASE_URL = "[https://https://zhffxmjirswydezlrxsq.supabase.co/rest/v1/_REF.supabase.co](https://zhffxmjirswydezlrxsq.supabase.co/rest/v1/)";
export const SUPABASE_ANON_KEY = "sb_publishable_KWxwWAx69QFcGxBEOwTb8A_bqDUVYOy";
```

Use the public key only. The service-role key bypasses Row Level Security and must stay out of this project.

The SQL script creates:

- `profiles`, `conversations`, `messages`, and `read_receipts`
- a profile row whenever someone registers
- policies so people can read profiles, but only participants can read a conversation
- sender-only message deletes
- the public `avatars` storage bucket, limited to 2 MB images
- realtime publication for messages, conversations, and profiles

In **Database → Publications**, `supabase_realtime` should include those three tables. The script adds them. If live updates stay on “Connecting…”, open **Database → Replication** and enable the three tables.

## Run the app

ES modules do not run from a `file://` address. From this folder:

```powershell
npx --yes serve -l 3000
```

Or:

```powershell
py -3 -m http.server 3000
```

Open `http://localhost:3000`.

Register two accounts (a normal window and a private window is enough). Search by display name, username, or the other person’s full email, then send a message. Each person can delete their own messages. Closing the tab marks that account offline.

## What the security rules do

- A signed-in person can update only their own profile and can upload photos only into their own avatar folder.
- Email addresses are not returned by profile search. Finding someone by email requires the full address, and the result shows their name and username.
- Conversations are created through `get_or_create_conversation`, and the two ids are stored in a fixed order so the same pair cannot open two threads.
- Messages can be inserted or deleted only by the sender, and only inside a conversation they belong to.

## If something fails

| What you see | What to do |
| --- | --- |
| Connect Supabase screen | Replace both values in `js/config.js`, then use **Reload after saving config**. |
| Username or database function errors | Run `sql/schema.sql` again in the SQL Editor. |
| “Email not confirmed” | Use the link in the inbox, or turn off Confirm email for local testing. |
| Photo upload fails | Confirm the script finished the `storage.buckets` section. |
| Live stays on Connecting | Enable Replication for `messages`, `conversations`, and `profiles`. |
| Blank page | Open the site through `http://localhost:3000`, not by double-clicking `index.html`. |
