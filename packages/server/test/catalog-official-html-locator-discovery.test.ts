import { describe, expect, it } from "vitest";
import { extractOfficialHtmlLocators } from "../src/catalog/infrastructure/retrieval/adapters";

describe("official HTML locator discovery", () => {
  it("extracts and classifies exact official links from local HTML only", () => {
    const findings = extractOfficialHtmlLocators({
      baseLocator: "https://www.raspberrypi.com/products/raspberry-pi-5/",
      publisherDomains: ["raspberrypi.com"],
      html: `
        <a href="https://datasheets.raspberrypi.com/rpi5/raspberry-pi-5-mechanical-drawing.pdf">Mechanical drawing</a>
        <a href="/documentation/computers/raspberry-pi.html#gpio">40-pin GPIO pinout</a>
        <a href="https://pip.raspberrypi.com/categories/1098-design-files">CAD design files</a>
        <img src="/app/uploads/2023/10/raspberry-pi-5.jpg" alt="Raspberry Pi 5 front image">
        <a href="https://example.org/untrusted.step">CAD model</a>
      `,
    });

    expect(findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        exact_locator: "https://datasheets.raspberrypi.com/rpi5/raspberry-pi-5-mechanical-drawing.pdf",
        kinds: expect.arrayContaining(["mechanical"]),
        media_type_hint: "application/pdf",
      }),
      expect.objectContaining({
        exact_locator: "https://www.raspberrypi.com/documentation/computers/raspberry-pi.html",
        kinds: expect.arrayContaining(["pinout"]),
      }),
      expect.objectContaining({
        exact_locator: "https://pip.raspberrypi.com/categories/1098-design-files",
        kinds: expect.arrayContaining(["cad"]),
      }),
      expect.objectContaining({
        exact_locator: "https://www.raspberrypi.com/app/uploads/2023/10/raspberry-pi-5.jpg",
        kinds: expect.arrayContaining(["image"]),
        media_type_hint: "image/*",
      }),
    ]));
    expect(findings.some((finding) => finding.exact_locator.includes("example.org"))).toBe(false);
  });

  it("deduplicates equal locators and preserves all discovered kinds", () => {
    const findings = extractOfficialHtmlLocators({
      baseLocator: "https://www.raspberrypi.com/",
      publisherDomains: ["www.raspberrypi.com"],
      html: `
        <a href="/files/rpi5-design.step">Raspberry Pi 5 CAD model</a>
        <a href="/files/rpi5-design.step">Mechanical STEP drawing</a>
      `,
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      exact_locator: "https://www.raspberrypi.com/files/rpi5-design.step",
      kinds: ["cad", "mechanical"],
      media_type_hint: "model/step",
    });
  });
});
