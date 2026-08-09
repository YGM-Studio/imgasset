import { describe, expect, it } from "vitest";
import { showcaseSourceReference } from "../src/showcase-api.js";
import type { ShowcasePublishMetadata } from "../src/types.js";

describe("showcase API", () => {
  const metadata: Omit<ShowcasePublishMetadata, "sourceReference"> = {
    title: "Example",
    altText: "Example image",
    contentType: "decorative",
    placements: [{ slot: "wechat.home.inspiration", order: 5 }],
    publish: true
  };

  it("keeps the source reference stable when a draft is later published", () => {
    const bytes = Buffer.from("image");

    expect(showcaseSourceReference(bytes, metadata)).toBe(
      showcaseSourceReference(bytes, { ...metadata, publish: false })
    );
  });

  it("changes the source reference when material metadata changes", () => {
    const bytes = Buffer.from("image");

    expect(showcaseSourceReference(bytes, metadata)).not.toBe(
      showcaseSourceReference(bytes, {
        ...metadata,
        placements: [{ slot: "wechat.home.inspiration", order: 10 }]
      })
    );
  });
});
