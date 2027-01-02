import { useApiHost } from "@/api";
import { useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";
import ActivityIndicator from "../indicators/activity-indicator";
import { useResizeObserver } from "@/hooks/resize-observer";
import { isDesktop } from "react-device-detect";
import { cn } from "@/lib/utils";
import { useEnabledState } from "@/api/ws";

// If the container never reports a real height (e.g. it's rendered with
// zero size for a legitimate reason), fall back to the default height after
// this delay instead of waiting forever for a request to fire.
const RESOLVE_HEIGHT_FALLBACK_MS = 1000;

type CameraImageProps = {
  className?: string;
  camera: string;
  onload?: () => void;
  onerror?: () => void;
  searchParams?: string;
  // Whether the camera tile is currently visible to the user (on-screen and
  // the window/tab is focused). Defaults to true for callers that don't
  // track visibility (e.g. settings pages).
  visible?: boolean;
};

export default function CameraImage({
  className,
  camera,
  onload,
  onerror,
  searchParams = "",
  visible = true,
}: CameraImageProps) {
  const { data: config } = useSWR("config");
  const apiHost = useApiHost();
  const [imageLoaded, setImageLoaded] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);

  const cameraConfig = config?.cameras?.[camera];
  const { name } = cameraConfig ?? { name: camera };
  const { payload: enabledState } = useEnabledState(camera);
  const enabled = enabledState ? enabledState === "ON" : true;

  const [{ width: containerWidth, height: containerHeight }] =
    useResizeObserver(containerRef);

  // Track whether the resize observer has reported a real, nonzero height
  // yet. Setting the image src before that happens would use the 360
  // fallback height, and then re-fire a second request once the real height
  // resolves a frame later, doubling every camera's initial image load.
  const [hasResolvedHeight, setHasResolvedHeight] = useState(false);
  const hasResolvedHeightRef = useRef(false);

  useEffect(() => {
    if (hasResolvedHeightRef.current) {
      return;
    }

    if (containerHeight > 0) {
      hasResolvedHeightRef.current = true;
      setHasResolvedHeight(true);
      return;
    }

    const timeout = setTimeout(() => {
      hasResolvedHeightRef.current = true;
      setHasResolvedHeight(true);
    }, RESOLVE_HEIGHT_FALLBACK_MS);

    return () => clearTimeout(timeout);
  }, [containerHeight]);

  const requestHeight = useMemo(() => {
    if (!cameraConfig || !hasResolvedHeight || containerHeight == 0) {
      return 360;
    }

    return Math.min(
      cameraConfig.detect.height,
      Math.round(containerHeight * (isDesktop ? 1.1 : 1.25)),
    );
  }, [cameraConfig, containerHeight, hasResolvedHeight]);

  const [isPortraitImage, setIsPortraitImage] = useState(false);

  useEffect(() => {
    setImageLoaded(false);
    setIsPortraitImage(false);
  }, [camera]);

  useEffect(() => {
    if (!config || !imgRef.current || !hasResolvedHeight || !visible) {
      return;
    }

    const newSrc = `${apiHost}api/${name}/latest.webp?height=${requestHeight}${
      searchParams ? `&${searchParams}` : ""
    }`;

    if (imgRef.current.src !== newSrc) {
      imgRef.current.src = newSrc;
    }
  }, [
    apiHost,
    name,
    searchParams,
    requestHeight,
    config,
    camera,
    hasResolvedHeight,
    visible,
  ]);

  const handleImageLoad = () => {
    if (imgRef.current && containerWidth && containerHeight) {
      const { naturalWidth, naturalHeight } = imgRef.current;
      setIsPortraitImage(
        naturalWidth / naturalHeight < containerWidth / containerHeight,
      );
    }

    setImageLoaded(true);

    if (onload) {
      onload();
    }
  };

  return (
    <div className={className} ref={containerRef}>
      {enabled ? (
        <img
          ref={imgRef}
          className={cn(
            "object-contain",
            imageLoaded
              ? isPortraitImage
                ? "h-full w-auto"
                : "h-auto w-full"
              : "invisible",
            "rounded-lg md:rounded-2xl",
          )}
          onLoad={handleImageLoad}
          onError={onerror}
          loading="lazy"
        />
      ) : (
        <div className="size-full rounded-lg border-2 border-muted bg-background_alt text-center md:rounded-2xl" />
      )}
      {!imageLoaded && enabled ? (
        <div className="absolute bottom-0 left-0 right-0 top-0 flex items-center justify-center">
          <ActivityIndicator className={"w-full [.bg-black_&]:text-white"} />
        </div>
      ) : null}
    </div>
  );
}
