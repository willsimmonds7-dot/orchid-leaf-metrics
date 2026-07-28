/**
 * Shared domain types.
 *
 * Pixel coordinates are always in ORIGINAL captured-image space, never in
 * screen or preview space. Screen coordinates depend on device, orientation
 * and preview crop, so a polygon stored in screen space is unusable as a
 * training label once the phone model changes.
 */

export type Uuid = string;

export type ScaleMethod =
  | 'fiducial'
  | 'pot_rim'
  | 'depth_sensor'
  | 'fixed_rig'
  | 'manual'
  | 'none';

export type LeafClass = 'heart' | 'mature' | 'neighbour' | 'unclear';

export type AnnotationSource =
  | 'grower_tap'
  | 'grower_corrected'
  | 'expert'
  | 'model';

export type ReviewStatus = 'unreviewed' | 'approved' | 'rejected';

/**
 * `failed` is transient and retried. `abandoned` is terminal: the local image
 * file is gone or the upload has failed too many times to be worth retrying.
 * The two must be distinguishable, because a state that is retried forever and
 * never reported is indistinguishable from a queue that is working.
 */
export type UploadState = 'pending' | 'uploading' | 'stored' | 'failed' | 'abandoned';

export interface Point {
  x: number;
  y: number;
}

/** Grey-ish image buffer the quality gate operates on. RGBA, 4 bytes/px. */
export interface RgbaImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface QualityMetrics {
  /** Variance of Laplacian, normalised to a fixed working width. */
  blurScore: number;
  /** Fraction of LEAF pixels that are clipped highlights. */
  highlightFraction: number;
  /** Fraction of the central box that is leaf tissue. */
  centreOccupancy: number;
  /** Fraction of the whole frame that is leaf tissue. */
  leafCoverage: number;
  /** Absolute device tilt from vertical, degrees. Null if unavailable. */
  tiltDeg: number | null;
}

export type QualityIssue =
  | 'blurred'
  | 'overexposed'
  | 'centre_not_plant'
  | 'low_leaf_coverage'
  | 'tilted';

export interface QualityResult {
  metrics: QualityMetrics;
  passed: boolean;
  /** Blocking problems. */
  errors: QualityIssue[];
  /** Non-blocking; shown as advice. */
  warnings: QualityIssue[];
}

export interface Plant {
  id: Uuid;
  batchId: Uuid;
  benchId: Uuid | null;
  code: string;
  tagPayload: string | null;
  status: 'active' | 'discarded' | 'sold' | 'lost';
}

/**
 * Site-level scale configuration, mirrored from the server so the settings
 * screen and the capture path both work with no signal.
 */
export interface SiteScaleSettings {
  id: Uuid;
  name: string | null;
  /** Fallback used when a batch has no diameter of its own. */
  defaultPotDiameterMm: number | null;
  scaleMethod: ScaleMethod;
  /** Printed side length of the ArUco tag, mm. */
  fiducialSizeMm: number | null;
}

export interface BatchScale {
  id: Uuid;
  siteId: Uuid;
  code: string | null;
  /** Null means "not set for this batch", never zero and never a default. */
  potDiameterMm: number | null;
}

/**
 * The outcome of resolving scale settings for one plant.
 *
 * `potDiameterMm` is null whenever no diameter is configured at either level.
 * That null is the product working as intended: `px_per_mm` then stays null,
 * `length_mm` stays null, and the measurement is honestly unscaled. Substituting
 * a plausible diameter here would produce a growth rate that looks entirely
 * normal and is wrong by a constant factor nobody can later recover.
 */
export interface ResolvedScale {
  potDiameterMm: number | null;
  /** Which level supplied the diameter — the audit trail for a wrong number. */
  potDiameterSource: 'batch' | 'site' | null;
  scaleMethod: ScaleMethod;
  fiducialSizeMm: number | null;
  /** Whether `scaleMethod` can actually be satisfied for this plant. */
  resolvable: boolean;
  /** Why not, when `resolvable` is false — for the UI to show, not to work around. */
  reason: ScaleUnresolvedReason | null;
}

export type ScaleUnresolvedReason =
  | 'no_site_settings'
  | 'no_pot_diameter'
  | 'no_fiducial_size'
  | 'scale_method_none';

export interface CaptureSession {
  id: Uuid;
  organisationId: Uuid;
  benchId: Uuid | null;
  operatorId: Uuid | null;
  startedAt: string;
  endedAt: string | null;
  protocolVersion: string;
  appVersion: string;
  deviceModel: string;
}

export interface Capture {
  /** Client-generated; stable across offline creation and later sync. */
  clientUuid: Uuid;
  sessionId: Uuid;
  plantId: Uuid;
  capturedAt: string;
  localUri: string;
  storagePath: string | null;
  imageWidth: number;
  imageHeight: number;
  quality: QualityMetrics;
  qualityPassed: boolean;
  pxPerMm: number | null;
  scaleMethod: ScaleMethod;
  scaleConfidence: number | null;
  devicePitchDeg: number | null;
  deviceRollDeg: number | null;
  uploadState: UploadState;
}

export interface LeafAnnotation {
  clientUuid: Uuid;
  captureClientUuid: Uuid;
  leafClass: LeafClass;
  /** Original tap, retained after correction to measure assist quality. */
  tap: Point | null;
  polygon: Point[];
  source: AnnotationSource;
  wasCorrected: boolean;
  reviewStatus: ReviewStatus;
  createdAt: string;
}

export interface Measurement {
  clientUuid: Uuid;
  annotationClientUuid: Uuid;
  plantId: Uuid;
  measuredAt: string;
  lengthPx: number;
  widthPx: number;
  areaPx: number;
  pxPerMm: number | null;
  method: 'tap_assisted' | 'manual_polygon' | 'model' | 'caliper';
  isGroundTruth: boolean;
}

/** Rows waiting to be pushed to Supabase. */
export interface OutboxItem {
  id: number;
  entity: 'capture' | 'annotation' | 'measurement' | 'session';
  clientUuid: Uuid;
  payload: string;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: number;
  createdAt: number;
}
