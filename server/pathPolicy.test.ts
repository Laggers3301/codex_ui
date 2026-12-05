import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveProjectFilePath } from "./pathPolicy.js";

it("limits missing upload recovery to the original user's directory", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "upload-path-policy-"));
  try {
    const project = path.join(root, "project");
    const uploads = path.join(root, "uploads");
    const missing = path.join(uploads, "gxc", "old", "image.png");
    const otherUserImage = path.join(uploads, "gyj", "new", "image.png");
    await fs.mkdir(path.dirname(otherUserImage), { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(otherUserImage, "private");
    const options = { allowOutsideRoot: true, allowLegacyUploadRoots: [uploads] };

    expect(() => resolveProjectFilePath(project, missing, options)).toThrow("File does not exist.");

    const sameUserImage = path.join(uploads, "gxc", "recovered", "recovered.png");
    await fs.mkdir(path.dirname(sameUserImage), { recursive: true });
    await fs.writeFile(sameUserImage, "owned");
    expect(resolveProjectFilePath(project, path.join(uploads, "gxc", "old", "recovered.png"), options).filePath)
      .toBe(await fs.realpath(sameUserImage));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
