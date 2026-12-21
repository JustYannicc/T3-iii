# Connect to one host with T3-iii

Each viewer controls one host at a time. Agents run on that host. Disconnecting or switching hosts doesn't send a stop request, move work or delete thread history. Reconnect to the original host to see its work again.

Use this fork's client on your private Tailscale network with an approved server that already requires authentication. Get a fresh direct pairing link for each new viewer. Check that it points to the approved host before using it and keep it private.

## Connect

- **In a browser**, open the host's direct pairing link. Its web app uses the host serving the page if you haven't chosen another host. On later visits, open the web app directly.
- **On desktop**, choose **Add pairing link** on the unpaired home screen or go to **Settings → Environments**. Choose **Add environment**, paste the link into **Host** under **Remote link**, check the address and choose **Add environment** again.
- **On mobile**, tap **+** in **Settings → Environments**. Paste the link into **Address**, check the address and tap the checkmark.

If prompted, choose **Replace host** only if you want to switch. Other saved hosts stay on this device and remain inactive, even if the selected host goes offline.

Check the host name in **Settings → Environments**. For a host added with **Add environment**, wait for **Connected**. Cached threads can remain visible offline.

## Disconnect or switch back

Open **Settings → Environments**.

- **Pause a connection.** Switch the host off to keep its pairing. Switch it back on to reconnect. The host serving a browser page has no switch. Close its tabs to disconnect that viewer.
- **Return to a saved host.** On web or desktop, choose **Use this host** under **Other saved hosts** and confirm if asked. On mobile, tap the host under **Saved hosts**, then **Use this host** or **Use instead of** the current host. A host saved only through SSH or T3 Connect needs a new direct pairing.
- **Forget a pairing.** Save any drafts you need first. On web or desktop, open the paired host's **…** menu and choose **Remove from this device…**. On mobile, open the host, expand its row under **Connection** and tap the trash icon. For an inactive saved pairing, choose **Forget**. Removal clears the local pairing and cached threads and can discard drafts. You'll need to pair again.

## What direct pairing leaves out

There's no local desktop fallback, SSH launch, T3 Connect relay or balancing across machines. Mobile background push through T3 Connect is unavailable. Check activity in the app. Webhook tasks have no hosted delivery URL. An external sender can't reach a private host just because you've paired a viewer.
