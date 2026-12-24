import { notFound } from "next/navigation";
import { ListingDetailGate } from "@/components/property/ListingDetailGate";
import { apiFetchListingById } from "@/lib/listings-client";
import { ListingTeaser } from "@/lib/types";

// Next.js 16: params is a Promise — must be awaited (breaking change from
// the training-data-era synchronous API).
//
// REVISION (Website Revision Spec §3B): this page used to render the full
// property detail to anyone. It now resolves the listing, reduces it to its
// PUBLIC TEASER, and hands only that across the client boundary.
//
// Why the reduction happens here, on the server, and not inside the gate:
// props passed to a client component are serialised into the RSC payload
// embedded in the HTML. Passing the whole listing and merely *rendering* less
// of it would have left the description, specification and amenity list
// sitting in the page source of every anonymous request — gated in appearance
// only. Building the teaser here is what makes the gate real.
//
// The route itself still exists and still resolves, so shared links and
// bookmarks land on a real property rather than a 404.
export default async function ListingDetailPage({ params }: PageProps<"/listing/[id]"> ) {
  const { id } = await params;

  let listing;
  try {
    listing = await apiFetchListingById(id);
  } catch {
    notFound();
  }

  const teaser: ListingTeaser = {
    id: listing.id,
    type: listing.type,
    title: listing.title,
    price: listing.price,
    currency: listing.currency,
    state: listing.state,
    lga: listing.lga,
    bedrooms: listing.bedrooms,
    photoUrl: listing.photoUrl,
    verified: listing.verified,
    availability: listing.availability,
    viewCount: listing.viewCount,
    rentDuration: listing.rentDuration,
    // The category label only — never the room records, the available count,
    // the per-room rent or the facility details. Those stay behind the wall
    // (REVISION_LOG.md §15).
    occupancyType: listing.occupancyType,
    galleryCount: listing.galleryUrls?.length ?? 1,
    isBold: listing.isBold,
    createdAt: listing.createdAt,
    // Picked field by field: nothing else the API sends about the advertiser may ride into the page.
    landlordResponse: listing.landlordResponse && {
      rated: listing.landlordResponse.rated,
      ratePercent: listing.landlordResponse.ratePercent,
      typicalReplyHours: listing.landlordResponse.typicalReplyHours,
      windowDays: listing.landlordResponse.windowDays,
    },
  };

  return <ListingDetailGate teaser={teaser} />;
}