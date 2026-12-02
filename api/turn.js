export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed." });
  }

  const keyId = process.env.CLOUDFLARE_TURN_KEY_ID;
  const keySecret = process.env.CLOUDFLARE_TURN_KEY_SECRET;
  if (!keyId || !keySecret) {
    return res.status(500).json({ error: "TURN relay is not configured on the server." });
  }

  try {
    const response = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${keySecret}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ ttl: 3600 })
      }
    );
    const data = await response.json();
    if (!response.ok || !Array.isArray(data.iceServers)) {
      console.error("Cloudflare TURN credential request failed:", data);
      return res.status(502).json({ error: "Could not obtain connection relay credentials." });
    }

    res.setHeader("Cache-Control", "no-store, private");
    return res.status(200).json({ iceServers: data.iceServers });
  } catch (error) {
    console.error("TURN credential endpoint error:", error);
    return res.status(502).json({ error: "Connection relay is temporarily unavailable." });
  }
}
