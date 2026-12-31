import {
  Amenity,
  BathroomType,
  ContentItemState,
  FurnishingStatus,
  LandlordResponse,
  ListingAvailability,
  ListingType,
  OccupancyType,
  PropertyListing,
  PropertyType,
  RentDuration,
  SharedRoom,
} from "./types";
import { request as apiRequest, authedRequest as apiAuthedRequest, apiGetPresignedUpload } from "./backend-client";

// ---------------------------------------------------------------------------
// Naming translation — same reasoning as backend-client.ts's role mapping:
// the backend's Prisma enums can't contain hyphens, so several fields use
// underscores server-side while the frontend keeps its existing hyphenated
// vocabulary. Translated once, here, at the API boundary.
// ---------------------------------------------------------------------------

type BackendRentDuration = "short_term" | "long_term";
type BackendBathroomType = "private_bath" | "shared_bath";
type BackendFurnishingStatus = "furnished" | "semi_furnished" | "unfurnished";
type BackendAmenity =
  | "borehole" | "power_backup" | "gated_security" | "parking"
  | "air_conditioning" | "fitted_kitchen" | "swimming_pool" | "balcony";
type BackendContentItemState = "pending_review" | "live" | "rejected";

const RENT_DURATION_TO_BACKEND: Record<RentDuration, BackendRentDuration> = {
  "short-term": "short_term",
  "long-term": "long_term",
};
const RENT_DURATION_TO_FRONTEND: Record<BackendRentDuration, RentDuration> = {
  short_term: "short-term",
  long_term: "long-term",
};

const BATHROOM_TYPE_TO_BACKEND: Record<BathroomType, BackendBathroomType> = {
  private: "private_bath",
  shared: "shared_bath",
};
const BATHROOM_TYPE_TO_FRONTEND: Record<BackendBathroomType, BathroomType> = {
  private_bath: "private",
  shared_bath: "shared",
};

const FURNISHING_TO_BACKEND: Record<FurnishingStatus, BackendFurnishingStatus> = {
  furnished: "furnished",
  "semi-furnished": "semi_furnished",
  unfurnished: "unfurnished",
};
const FURNISHING_TO_FRONTEND: Record<BackendFurnishingStatus, FurnishingStatus> = {
  furnished: "furnished",
  semi_furnished: "semi-furnished",
  unfurnished: "unfurnished",
};

const AMENITY_TO_BACKEND: Record<Amenity, BackendAmenity> = {
  borehole: "borehole",
  "power-backup": "power_backup",
  "gated-security": "gated_security",
  parking: "parking",
  "air-conditioning": "air_conditioning",
  "fitted-kitchen": "fitted_kitchen",
  "swimming-pool": "swimming_pool",
  balcony: "balcony",
};
const AMENITY_TO_FRONTEND: Record<BackendAmenity, Amenity> = {
  borehole: "borehole",
  power_backup: "power-backup",
  gated_security: "gated-security",
  parking: "parking",
  air_conditioning: "air-conditioning",
  fitted_kitchen: "fitted-kitchen",
  swimming_pool: "swimming-pool",
  balcony: "balcony",
};

const STATUS_TO_FRONTEND: Record<BackendContentItemState, ContentItemState> = {
  pending_review: "pending-review",
  live: "live",
  rejected: "rejected",
};

interface BackendSharedRoom {
  id: string;
  label: string;
  status: "available" | "occupied"; // identical vocabulary both sides
}
interface BackendSharedDetails {
  totalRooms: number;
  bathroomType: BackendBathroomType;
  kitchenShared: boolean;
  maxOccupantsPerRoom: number;
  rentPerRoom: number;
  rooms: BackendSharedRoom[];
}
interface BackendListing {
  id: string;
  landlordId: string;
  type: ListingType; // "rent" | "sale" — identical both sides
  title: string;
  description: string;
  price: number;
  currency: string;
  state: string;
  lga: string | null;
  bedrooms: number;
  bathrooms: number | null;
  rentDuration: BackendRentDuration | null;
  propertyType: PropertyType | null; // identical vocabulary both sides
  furnishing: BackendFurnishingStatus | null;
  amenities: BackendAmenity[];
  photoUrl: string;
  /** Full gallery — present on GET /listings/:id only. List endpoints omit
      it and send `galleryCount` instead. */
  galleryUrls?: string[];
  galleryCount?: number;
  verified: boolean;
  status: BackendContentItemState;
  availability?: ListingAvailability; // identical vocabulary both sides
  isPublished?: boolean;
  viewCount: number;
  occupancyType: OccupancyType | null; // identical vocabulary both sides
  shared: BackendSharedDetails | null;
  createdAt: string;
  updatedAt: string;
  isBold?: boolean;
  renewedAt?: string | null;
  boldUntil?: string | null;
  boldPausedSeconds?: number | null;
  nextRenewAt?: string | null;
  landlordResponse?: LandlordResponse;
}

function toFrontendListing(b: BackendListing): PropertyListing {
  return {
    id: b.id,
    landlordId: b.landlordId,
    type: b.type,
    title: b.title,
    price: b.price,
    currency: b.currency as "USD" | "NGN",
    state: b.state,
    lga: b.lga ?? undefined,
    bedrooms: b.bedrooms,
    rentDuration: b.rentDuration ? RENT_DURATION_TO_FRONTEND[b.rentDuration] : undefined,
    propertyType: b.propertyType ?? undefined,
    bathrooms: b.bathrooms ?? undefined,
    furnishing: b.furnishing ? FURNISHING_TO_FRONTEND[b.furnishing] : undefined,
    amenities: b.amenities.map((a) => AMENITY_TO_FRONTEND[a]),
    photoUrl: b.photoUrl,
    galleryUrls: b.galleryUrls,
    galleryCount: b.galleryCount ?? b.galleryUrls?.length,
    verified: b.verified,
    status: STATUS_TO_FRONTEND[b.status],
    createdAt: b.createdAt,
    isBold: b.isBold ?? false,
    renewedAt: b.renewedAt ?? undefined,
    boldUntil: b.boldUntil ?? undefined,
    boldPausedSeconds: b.boldPausedSeconds ?? undefined,
    nextRenewAt: b.nextRenewAt ?? undefined,
    landlordResponse: b.landlordResponse,
    availability: b.availability ?? "available",
    isPublished: b.isPublished ?? true,
    viewCount: b.viewCount,
    description: b.description,
    occupancyType: b.occupancyType ?? undefined,
    shared: b.shared
      ? {
          totalRooms: b.shared.totalRooms,
          bathroomType: BATHROOM_TYPE_TO_FRONTEND[b.shared.bathroomType],
          kitchenShared: b.shared.kitchenShared,
          maxOccupantsPerRoom: b.shared.maxOccupantsPerRoom,
          rentPerRoom: b.shared.rentPerRoom,
          rooms: b.shared.rooms.map((r): SharedRoom => ({ id: r.id, label: r.label, status: r.status })),
        }
      : undefined,
  };
}

// ---------------------------------------------------------------------------
// Photo upload — straight from the browser to S3 via a presigned URL (the
// same path ad images use), so the database only ever stores the short
// resulting URL. The backend rejects inline `data:` images outright.
// ---------------------------------------------------------------------------
const EXTENSION_BY_TYPE: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** Uploads one wizard photo (an in-browser blob: URL) and returns its public URL. */
export async function uploadListingPhoto(objectUrl: string, index: number): Promise<string> {
  const blob = await fetch(objectUrl).then((r) => r.blob());
  const fileType = blob.type || "image/jpeg";
  const presigned = await apiGetPresignedUpload({
    purpose: "listing-photo",
    fileName: `photo-${index + 1}.${EXTENSION_BY_TYPE[fileType] ?? "jpg"}`,
    fileType,
    fileSize: blob.size,
  });
  const res = await fetch(presigned.uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": fileType },
    body: blob,
  });
  if (!res.ok) throw new Error(`Photo upload failed (${res.status}).`);
  if (!presigned.publicUrl) throw new Error("Photo upload didn't return a public URL.");
  return presigned.publicUrl;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface CreateListingInput {
  type: ListingType;
  description: string;
  price: number;
  currency?: string;
  state: string;
  lga?: string;
  bedrooms: number;
  bathrooms?: number;
  rentDuration?: RentDuration;
  propertyType?: PropertyType;
  furnishing?: FurnishingStatus;
  amenities?: Amenity[];
  photoUrl: string;
  galleryUrls?: string[];
  occupancyType?: OccupancyType;
  shared?: {
    totalRooms: number;
    bathroomType: BathroomType;
    kitchenShared: boolean;
    maxOccupantsPerRoom: number;
    rentPerRoom: number;
    rooms: string[]; // room labels, e.g. "Room 1", "Room 2"
  };
}

export async function apiCreateListing(input: CreateListingInput): Promise<PropertyListing> {
  const body = {
    ...input,
    rentDuration: input.rentDuration ? RENT_DURATION_TO_BACKEND[input.rentDuration] : undefined,
    amenities: input.amenities?.map((a) => AMENITY_TO_BACKEND[a]),
    furnishing: input.furnishing ? FURNISHING_TO_BACKEND[input.furnishing] : undefined,
    shared: input.shared
      ? { ...input.shared, bathroomType: BATHROOM_TYPE_TO_BACKEND[input.shared.bathroomType] }
      : undefined,
  };
  const result = await apiAuthedRequest<BackendListing>("/listings", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return toFrontendListing(result);
}

export interface ListingSearchFilters {
  state?: string;
  type?: ListingType;
  minPrice?: number;
  maxPrice?: number;
  bedrooms?: number;
  rentDuration?: RentDuration;
  page?: number;
  limit?: number;
}

export async function apiSearchListings(
  filters: ListingSearchFilters = {},
): Promise<{ listings: PropertyListing[]; pagination: { page: number; limit: number; total: number; totalPages: number } }> {
  const params = new URLSearchParams();
  if (filters.state) params.set("state", filters.state);
  if (filters.type) params.set("type", filters.type);
  if (filters.minPrice) params.set("minPrice", String(filters.minPrice));
  if (filters.maxPrice) params.set("maxPrice", String(filters.maxPrice));
  if (filters.bedrooms) params.set("bedrooms", String(filters.bedrooms));
  if (filters.rentDuration) params.set("rentDuration", RENT_DURATION_TO_BACKEND[filters.rentDuration]);
  if (filters.page) params.set("page", String(filters.page));
  if (filters.limit) params.set("limit", String(filters.limit));

  const query = params.toString();
  const result = await apiRequest<{
    listings: BackendListing[];
    pagination: { page: number; limit: number; total: number; totalPages: number };
  }>(`/listings${query ? `?${query}` : ""}`);

  return { listings: result.listings.map(toFrontendListing), pagination: result.pagination };
}

export async function apiFetchListingById(id: string, options: { countView?: boolean } = {}): Promise<PropertyListing> {
  const countView = options.countView ?? true;
  // authedRequest, not the plain request() this used before: the backend now
  // returns the full record only to a request that actually carries a valid
  // token (see listings.routes.js's redactForAnonymous) — an anonymous
  // request gets the public teaser fields regardless of what this app
  // intends to render with them. ListingFullDetail.tsx is only ever mounted
  // for a signed-in visitor (ListingDetailGate.tsx), so this needs to prove
  // that to the backend, not just to the React tree. Safe to call
  // unconditionally: with no stored token, this just sends a token the
  // backend's optionalAuthenticate rejects and treats as anonymous — the
  // server-rendered teaser page (app/(public)/listing/[id]/page.tsx) already
  // has no token to send either way.
  const result = await apiAuthedRequest<BackendListing>(`/listings/${id}${countView ? "" : "?count=false"}`);
  return toFrontendListing(result);
}

export async function apiFetchMyListings(): Promise<PropertyListing[]> {
  const result = await apiAuthedRequest<BackendListing[]>("/listings/mine");
  return result.map(toFrontendListing);
}

export async function apiUpdateListing(
  id: string,
  patch: Partial<Pick<CreateListingInput, "description" | "price" | "bedrooms" | "bathrooms" | "photoUrl" | "galleryUrls"> & { availability: ListingAvailability; isPublished: boolean }>,
): Promise<PropertyListing> {
  const result = await apiAuthedRequest<BackendListing>(`/listings/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  return toFrontendListing(result);
}

/** Reposts an ad to the top of the new listings (Terms 4.12). Doesn't change when it was first posted. */
export async function apiRenewListing(id: string): Promise<PropertyListing> {
  return toFrontendListing(await apiAuthedRequest<BackendListing>(`/listings/${id}/renew`, { method: "POST" }));
}

/** The signed-in landlord's own response record, and whether it is currently hiding their ads from search. */
export interface MyResponseRate {
  rated: boolean;
  ratePercent: number | null;
  typicalReplyHours: number | null;
  windowDays: number;
  counted: number;
  answered: number;
  waiting: number;
  hidden: boolean;
  hiddenListingCount: number;
  exemptListingCount: number;
  rules: { windowDays: number; graceHours: number; hideAfterEnquiries: number; hideBelowPercent: number };
}
export const apiFetchMyResponseRate = () => apiAuthedRequest<MyResponseRate>("/listings/mine/response-rate");

export async function apiDeleteListing(id: string): Promise<void> {
  await apiAuthedRequest<void>(`/listings/${id}`, { method: "DELETE" });
}

export async function apiSetRoomStatus(
  listingId: string,
  roomId: string,
  status: "available" | "occupied",
): Promise<BackendSharedRoom> {
  return apiAuthedRequest<BackendSharedRoom>(`/listings/${listingId}/rooms/${roomId}`, {
    method: "PATCH",
    body: JSON.stringify({ status }),
  });
}

// ---------------------------------------------------------------------------
// Saved homes — real persistence for dashboard/saved/page.tsx, which
// previously stood in with hardcoded demo data. Not role-restricted
// server-side (see saved.routes.js) — any signed-in user can save.
// ---------------------------------------------------------------------------

export async function apiFetchSavedListings(): Promise<PropertyListing[]> {
  const result = await apiAuthedRequest<BackendListing[]>("/saved");
  return result.map(toFrontendListing);
}

export async function apiSaveListing(listingId: string): Promise<void> {
  await apiAuthedRequest<void>(`/saved/${listingId}`, { method: "PUT" });
}

export async function apiUnsaveListing(listingId: string): Promise<void> {
  await apiAuthedRequest<void>(`/saved/${listingId}`, { method: "DELETE" });
}