/**
 * The camera.
 *
 * ## The resolution problem, stated before it bites
 *
 * `THRESHOLDS` in `quality/qualityGate.ts` were calibrated on three frames shot
 * at 4284 x 5712 by a phone camera app. A `getUserMedia` video track is not that
 * frame. Browsers cap the preview stream well below the sensor's still
 * resolution — 1920 x 1080 is common, 4K is the realistic ceiling — and a frame
 * grabbed from the preview has been through the browser's own scaler and its
 * video encoder before this code ever sees it.
 *
 * That matters most for `blurScore`, which is a variance of Laplacian and is the
 * single most resample-sensitive number in the gate. A 1080p preview frame
 * upscaled or padded to the working width will not score what a downscaled 5712
 * px frame scores, and the threshold would then be screening something it was
 * never derived from.
 *
 * So the still is taken at the highest resolution the platform will give, in
 * this order:
 *
 *   1. `ImageCapture.takePhoto()` — the actual still pipeline, full sensor
 *      resolution, no video encoder in the path. Chrome and Android only.
 *   2. A canvas grab of the video frame at the track's own resolution, after
 *      asking for the largest track the device will provide.
 *
 * Route 2 is a real quality regression against the native app, not a detail. It
 * is recorded in CAPTURE_PROTOCOL.md alongside the standing action to re-derive
 * the thresholds with `tools/calibrate_quality.ts` on frames that have been
 * through this exact path. Until that is done the gate is directionally right
 * and its absolute cut-offs are provisional — which is the same honest position
 * the native `imageSource.ts` already documents for its own resampling, and is
 * stated here rather than discovered in a greenhouse.
 *
 * ## The file-input escape hatch
 *
 * `<input type="file" accept="image/*" capture="environment">` hands the capture
 * to the OS camera app and returns a full-resolution still — better pixels than
 * either route above. It is kept as a fallback rather than the default because
 * it gives up the live overlay: the framing guide that keeps the plant centred
 * is the reason `centreOccupancy` means anything, and a grower composing in the
 * system camera app has no guide at all. Frames beat pixels here.
 */

export interface OpenCamera {
  stream: MediaStream;
  track: MediaStreamTrack;
  /** What the track actually gave us, which is often not what was asked for. */
  width: number;
  height: number;
}

export interface Still {
  blob: Blob;
  width: number;
  height: number;
}

export class CameraError extends Error {
  constructor(
    message: string,
    /** 'denied' is the only one with a user-facing remedy; the UI says so. */
    readonly kind: 'denied' | 'none' | 'unsupported' | 'failed',
  ) {
    super(message);
  }
}

/**
 * Open the rear camera.
 *
 * `facingMode: { ideal: 'environment' }` rather than `exact`. Exact fails
 * outright on a device that does not label its cameras — some Android tablets,
 * and every desktop — and a grower on a borrowed device would get "no camera"
 * for a camera that is sitting right there. Ideal falls back to whatever exists,
 * and the framing guide makes it obvious if the wrong one opened.
 *
 * The dimension constraints are `ideal`, not `min`, for the same reason: a `min`
 * the hardware cannot meet is an OverconstrainedError, i.e. no camera at all
 * rather than a smaller one.
 */
export async function openCamera(): Promise<OpenCamera> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new CameraError(
      'This browser cannot open the camera. On iOS the app must be opened in Safari.',
      'unsupported',
    );
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 4096 },
        height: { ideal: 3072 },
      },
      audio: false,
    });
  } catch (e: any) {
    const name = String(e?.name ?? '');
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      throw new CameraError('Camera access was refused.', 'denied');
    }
    if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      throw new CameraError('No camera was found on this device.', 'none');
    }
    throw new CameraError(String(e?.message ?? e), 'failed');
  }

  const track = stream.getVideoTracks()[0];
  if (!track) {
    stream.getTracks().forEach((t) => t.stop());
    throw new CameraError('The camera opened with no video track.', 'failed');
  }
  const s = track.getSettings();
  return { stream, track, width: s.width ?? 0, height: s.height ?? 0 };
}

export function closeCamera(cam: OpenCamera | null): void {
  // Every track, not just the video one. A track left running holds the camera
  // indicator on and, on iOS, prevents the next getUserMedia from returning.
  cam?.stream.getTracks().forEach((t) => t.stop());
}

type ImageCaptureCtor = new (track: MediaStreamTrack) => { takePhoto(): Promise<Blob> };

/**
 * Take the still.
 *
 * `video` is the element already showing the preview: reusing it means the
 * canvas route captures exactly the frame the grower was looking at, rather than
 * a fresh one taken a beat later after the phone has moved.
 */
export async function grabStill(
  cam: OpenCamera,
  video: HTMLVideoElement,
): Promise<Still> {
  const IC = (globalThis as any).ImageCapture as ImageCaptureCtor | undefined;
  if (IC) {
    try {
      const blob = await new IC(cam.track).takePhoto();
      const dims = await blobDimensions(blob);
      return { blob, ...dims };
    } catch {
      // Fall through. takePhoto is implemented but throws on some Android
      // camera stacks, and a failed still is not a reason to refuse the
      // capture when a usable frame is on screen.
    }
  }
  return canvasGrab(video);
}

async function canvasGrab(video: HTMLVideoElement): Promise<Still> {
  // videoWidth, not the element's CSS width. The element is styled to fill the
  // screen; only videoWidth is the pixel grid the annotation coordinates are
  // later expressed in, and using the wrong one would scale every stored
  // polygon by the ratio between them.
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!width || !height) throw new CameraError('The preview had no frame yet.', 'failed');

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new CameraError('This browser refused a 2D canvas.', 'unsupported');
  ctx.drawImage(video, 0, 0, width, height);

  const blob = await new Promise<Blob | null>((resolve) =>
    // 0.95, not 1.0. Above about 0.95 a JPEG encoder spends bytes on noise, and
    // the file is going over a greenhouse's mobile link. Below it, blocking
    // artefacts start contributing to the sharpness score the gate reads.
    canvas.toBlob(resolve, 'image/jpeg', 0.95),
  );
  if (!blob) throw new CameraError('The frame could not be encoded.', 'failed');
  return { blob, width, height };
}

async function blobDimensions(blob: Blob): Promise<{ width: number; height: number }> {
  if ('createImageBitmap' in globalThis) {
    const bmp = await createImageBitmap(blob);
    const dims = { width: bmp.width, height: bmp.height };
    bmp.close();
    return dims;
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = () => rej(new CameraError('The still could not be decoded.', 'failed'));
      img.src = url;
    });
    return { width: img.naturalWidth, height: img.naturalHeight };
  } finally {
    URL.revokeObjectURL(url);
  }
}
