import { handleUpload } from "@vercel/blob/client";
import { put } from "@vercel/blob";

const MAX = 10 * 1024 * 1024;

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed." });
  }

  try {
    const result = await handleUpload({
      body: req.body,
      request: req,
      onBeforeGenerateToken: async (pathname, clientPayload) => {
        let details;
        try {
          details = JSON.parse(clientPayload || "{}");
        } catch {
          throw new Error("Invalid upload details.");
        }

        const id = typeof details.id === "string" ? details.id : "";
        const fileName = typeof details.fileName === "string"
          ? details.fileName.trim().replace(/[\\/\\0]/g, "_").slice(0, 180)
          : "";
        const mimeType = typeof details.mimeType === "string"
          ? details.mimeType.slice(0, 120)
          : "application/octet-stream";
        const size = Number(details.size);

        if (!/^[a-f0-9]{32}$/i.test(id) || !fileName || !Number.isFinite(size) || size <= 0) {
          throw new Error("Choose a valid file and try again.");
        }
        if (size > MAX) {
          throw new Error("The file limit is 10 MB.");
        }
        if (!pathname.startsWith("dropzone/files/" + id + "/")) {
          throw new Error("Invalid upload destination.");
        }

        return {
          maximumSizeInBytes: MAX,
          tokenPayload: JSON.stringify({
            id,
            fileName,
            mimeType,
            size,
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
          })
        };
      },
      onUploadCompleted: async ({ blob, tokenPayload }) => {
        const details = JSON.parse(tokenPayload);
        const metadata = {
          ...details,
          fileUrl: blob.url,
          downloadUrl: blob.downloadUrl || blob.url
        };

        await put(
          "dropzone/meta/" + details.id + ".json",
          JSON.stringify(metadata),
          {
            access: "public",
            addRandomSuffix: false,
            contentType: "application/json",
            cacheControlMaxAge: 60
          }
        );
      }
    });

    return res.status(200).json(result);
  } catch (error) {
    console.error("Upload handler failed:", error);
    return res.status(400).json({
      error: error?.message || "Upload failed. Please try again."
    });
  }
}
