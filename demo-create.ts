/**
 * Create a listing from the stored session.
 *   npm run demo:session            # once
 *   TUTTI_IMAGE=./photo.jpg TUTTI_PUBLISH=1 npm run demo:create
 * Without TUTTI_PUBLISH it only validates and prints the form (nothing goes live).
 */
import { readFile } from "node:fs/promises";
import { loadClient } from "./demo-shared";
import type { NewListing } from "./src/index";

async function main(): Promise<void> {
  const client = await loadClient();
  const listing: NewListing = {
    category: "toys",
    title: "Testinserat bitte ignorieren",
    description: "Automatisch erstellt – wird gleich gelöscht.",
    price: 10,
    postalCode: process.env.TUTTI_PLZ ?? "5706",
    condition: "used",
    shippingAvailable: false,
    images: [],
  };

  const { form } = await client.listings.form({
    listingType: listing.category,
  });
  for (const f of form)
    console.log(
      `${f.mandatory ? "*" : " "} ${f.name.padEnd(28)} ${f.objectType.padEnd(10)} ${f.options?.map((o) => o.value).join("|") ?? ""}`,
    );

  if (!process.env.TUTTI_PUBLISH) {
    console.log("\nDry run. Set TUTTI_PUBLISH=1 to upload + publish.");
    return;
  }
  if (process.env.TUTTI_IMAGE) {
    const name = await client.listings.uploadImage(
      await readFile(process.env.TUTTI_IMAGE),
    );
    listing.images = [name];
    console.log(`uploaded ${name}`);
  }
  const id = await client.listings.create(listing);
  console.log(`published https://www.tutti.ch/de/vi/${id}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
