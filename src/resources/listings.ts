import { TuttiError, TuttiListingValidationError } from "../core/errors";
import type { GraphQLTransport } from "../core/graphql";
import type { HttpClient } from "../core/http";
import type {
  Listing,
  ListingForm,
  ListingFormValues,
  NewListing,
} from "../core/types";
import { getListingDetails } from "../operations";
import type { Session } from "../session/session";

/** Turn the friendly {@link NewListing} into the raw form value map. */
export function toFormValues(listing: NewListing): ListingFormValues {
  const values: ListingFormValues = {
    listingType: listing.category,
    images: listing.images ?? [],
    postalCode: listing.postalCode,
    price: listing.price,
    subject: listing.title,
    body: listing.description,
    ricardoCrosspostingEnabled: false,
  };
  if (listing.condition !== undefined)
    values["field:itemCondition"] = listing.condition;
  if (listing.shippingAvailable !== undefined)
    values["field:shippingAvailable"] = String(listing.shippingAvailable);
  for (const [k, v] of Object.entries(listing.fields ?? {}))
    values[k.startsWith("field:") ? k : `field:${k}`] = v;
  return { ...values, ...listing.extra };
}

/** Listing reads (GraphQL) and listing creation (REST, requires login). */
export class ListingsResource {
  constructor(
    private readonly transport: GraphQLTransport,
    private readonly http: HttpClient,
    private readonly session: Session,
  ) {}

  /** Full detail for a single listing by id. */
  async get(listingId: string): Promise<Listing> {
    return this.transport.request<Listing>(getListingDetails, {
      itemId: listingId,
    });
  }

  /**
   * Ask tutti for the insertion form for the given values. The field list
   * depends on `listingType` (category); fields with a missing or invalid value
   * carry an `error`. Use it to discover category-specific `field:*` options.
   */
  async form(values: ListingFormValues): Promise<ListingForm> {
    this.requireAuth();
    return (await this.http.request("POST", "/item/validate", {
      body: { values },
    })) as ListingForm;
  }

  /**
   * Upload one image. Returns the server filename to pass in
   * `NewListing.images`. Free accounts may attach up to 5 images per listing.
   */
  async uploadImage(
    image: Blob | ArrayBuffer | Uint8Array,
    filename = "image.jpeg",
    contentType = "image/jpeg",
  ): Promise<string> {
    this.requireAuth();
    const blob =
      image instanceof Blob
        ? image
        : new Blob([image as BlobPart], { type: contentType });
    const fd = new FormData();
    fd.append("image", blob, filename);
    const res = (await this.http.request("POST", "/item/imageUpload", {
      body: fd,
    })) as { imageFilename?: string };
    if (!res?.imageFilename)
      throw new TuttiError(`imageUpload returned no filename`);
    return res.imageFilename;
  }

  /**
   * Validate and publish a listing. Throws {@link TuttiListingValidationError}
   * (and publishes nothing) if any field is rejected. Returns the new listing id.
   *
   * Note: tutti has no drafts — a successful call goes live immediately.
   */
  async create(
    listing: NewListing | ListingFormValues,
    options: { validate?: boolean } = {},
  ): Promise<string> {
    this.requireAuth();
    const values = isNewListing(listing) ? toFormValues(listing) : listing;
    if (options.validate !== false) {
      const { form } = await this.form(values);
      const bad = form
        .filter((f) => f.error)
        .map((f) => ({
          name: f.name,
          label: f.label,
          message: f.error?.message ?? "",
        }));
      if (bad.length) throw new TuttiListingValidationError(bad);
    }
    const res = (await this.http.request("POST", "/item/save", {
      body: { values },
    })) as { listingId?: string };
    if (!res?.listingId) throw new TuttiError(`save returned no listingId`);
    return res.listingId;
  }

  private requireAuth(): void {
    if (!this.session.isAuthenticated)
      throw new TuttiError(
        "Listing creation requires a logged-in session (client.account.login / useToken).",
      );
  }
}

function isNewListing(x: NewListing | ListingFormValues): x is NewListing {
  return typeof (x as NewListing).category === "string" && "title" in x;
}
