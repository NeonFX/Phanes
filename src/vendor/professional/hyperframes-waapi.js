/* Derived from HyperFrames, Apache-2.0. Copyright HeyGen.
 * Upstream e426ce4eb44517db3f65105f1e05cb7b762cd950. Types/imports removed.
 * Diagnostic hook adapted; the original animation algorithms are preserved.
 * See LICENSE-HYPERFRAMES.txt and manifest.json. */
(() => {
'use strict';
function swallow(label, error) { (window.__creativeAdapterDiagnostics ||= []).push({ label, error: String(error).slice(0, 200) }); }

function holdAnimationAt(
  animation           ,
  timeMs        ,
  currentTimeSite        ,
  pauseSite        ,
)       {
  let pauseFailed = false;
  // Pause first so the pending pause holds the seek time, not the next frame's time.
  try {
    animation.pause();
  } catch (err) {
    pauseFailed = true;
    swallow(pauseSite, err);
  }
  try {
    animation.currentTime = timeMs;
  } catch (err) {
    swallow(currentTimeSite, err);
  }
  if (pauseFailed) {
    try {
      animation.pause();
    } catch (err) {
      swallow(pauseSite, err);
    }
  }
}


const isBrowserCreatedCss = (animation           )          =>
  (typeof CSSAnimation !== "undefined" && animation instanceof CSSAnimation) ||
  (typeof CSSTransition !== "undefined" && animation instanceof CSSTransition);

function createWaapiAdapter()                              {
  let didDiscover = false;
  let lastSeekTimeMs = 0;
  let animateHookInstalled = false;
  let hookedPrototype 
                  
                                     
                                                 
        
               ;
  let originalAnimate                                ;
  let installedAnimate                                ;
  const animations = new Set           ();
  let baselines = new WeakMap 
              
     
                                
                              
     
   ();

  const snapshotAnimations = (read = () => document.getAnimations()) => {
    if (!document.getAnimations) return [];
    try {
      return read();
    } catch {
      return [];
    }
  };

  const readAnimationTimeMs = (animation           ) => {
    const raw = Number(animation.currentTime);
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  };

  const normalizeInitialAnimationTimeMs = (animationTimeMs        , compositionTimeMs        ) => {
    if (compositionTimeMs <= 0) {
      return animationTimeMs;
    }

    if (animationTimeMs >= compositionTimeMs) {
      return Math.max(0, animationTimeMs - compositionTimeMs);
    }

    return animationTimeMs;
  };

  const shouldAnchorAtCompositionOrigin = (animation           , compositionTimeMs        ) =>
    !didDiscover &&
    compositionTimeMs === 0 &&
    (animation.playState === "running" || animation.playState === "finished") &&
    animation.playbackRate === 1 &&
    !!document.timeline &&
    animation.timeline === document.timeline &&
    !isBrowserCreatedCss(animation);

  const ensureBaseline = (animation           , compositionTimeMs        ) => {
    const existing = baselines.get(animation);
    if (existing) {
      return existing;
    }

    const baseline = {
      compositionTimeMs,
      animationTimeMs: shouldAnchorAtCompositionOrigin(animation, compositionTimeMs)
        ? 0
        : didDiscover
          ? normalizeInitialAnimationTimeMs(readAnimationTimeMs(animation), compositionTimeMs)
          : readAnimationTimeMs(animation),
    };
    baselines.set(animation, baseline);
    return baseline;
  };

  const trackAnimation = (animation           , compositionTimeMs        ) => {
    if (!animations.has(animation)) {
      animations.add(animation);
      const stopTracking = () => {
        animations.delete(animation);
      };
      try {
        animation.addEventListener("finish", stopTracking, { once: true });
        animation.addEventListener("cancel", stopTracking, { once: true });
      } catch (err) {
        swallow("runtime.adapters.waapi.site4", err);
      }
    }
    ensureBaseline(animation, compositionTimeMs);
  };

  const trackAnimations = (items             , compositionTimeMs        ) => {
    for (const animation of items) {
      trackAnimation(animation, compositionTimeMs);
    }
  };

  const installAnimateHook = () => {
    if (animateHookInstalled) return;
    if (typeof Element === "undefined") return;
    const proto = Element.prototype               
                                   
                                               
     ;
    if (typeof proto.animate !== "function" || proto.__hfOriginalAnimate) return;
    const original = proto.animate;
    try {
      Object.defineProperty(proto, "__hfOriginalAnimate", {
        value: original,
        configurable: true,
      });
      const wrappedAnimate = function (               ...args                                ) {
        const animation = original.apply(this, args);
        trackAnimation(animation, lastSeekTimeMs);
        return animation;
      };
      proto.animate = wrappedAnimate;
      hookedPrototype = proto;
      originalAnimate = original;
      installedAnimate = wrappedAnimate;
      animateHookInstalled = true;
    } catch {
      // Best-effort only. Existing animations are still discovered via snapshot.
    }
  };

  /**
   * End time (seconds, relative to composition start) for one animation.
   * `endSeconds` is set only when the timing is readable AND finite;
   * `unbounded` is true when a timing was read but its endTime is
   * Infinity/NaN (an infinite iteration count the caller can't auto-infer a
   * duration from) — distinct from "no timing available at all" (both
   * fields absent), which the caller should simply skip.
   */
  const inferAnimationEndSeconds = (
    animation           ,
  )                                            => {
    let timing                              = null;
    try {
      timing = animation.effect?.getComputedTiming?.() ?? null;
    } catch (err) {
      swallow("runtime.adapters.waapi.site4", err);
    }
    if (!timing) return {};
    const endTimeMs = Number(timing.endTime);
    if (!Number.isFinite(endTimeMs)) return { unbounded: true };
    const compositionStartSeconds = (baselines.get(animation)?.compositionTimeMs ?? 0) / 1000;
    return { endSeconds: compositionStartSeconds + endTimeMs / 1000 };
  };

  return {
    name: "waapi",
    discover: () => {
      installAnimateHook();
      trackAnimations(snapshotAnimations(), lastSeekTimeMs);
      didDiscover = true;
    },
    seek: (ctx) => {
      const timeMs = Math.max(0, (Number(ctx.time) || 0) * 1000);
      lastSeekTimeMs = timeMs;
      // document.getAnimations() is surprisingly expensive in Chromium even
      // when it returns [], and renderSeek calls this adapter once per frame.
      // After an empty discover, skip the per-frame global scan until authored
      // code creates a WAAPI animation via Element.animate (hooked above).
      if (!didDiscover || animations.size > 0) {
        trackAnimations(snapshotAnimations(ctx.pageAnimations), didDiscover ? timeMs : 0);
      }
      for (const animation of animations) {
        if (animation.playState === "idle" && isBrowserCreatedCss(animation)) {
          animations.delete(animation);
          continue;
        }
        const baseline = didDiscover
          ? ensureBaseline(animation, timeMs)
          : ensureBaseline(animation, 0);
        const localTimeMs =
          baseline.animationTimeMs + Math.max(0, timeMs - baseline.compositionTimeMs);
        holdAnimationAt(
          animation,
          localTimeMs,
          "runtime.adapters.waapi.site1",
          "runtime.adapters.waapi.site2",
        );
      }
    },
    pause: (ctx) => {
      if (!didDiscover) {
        trackAnimations(snapshotAnimations(ctx?.pageAnimations), lastSeekTimeMs);
      }
      for (const animation of animations) {
        try {
          animation.pause();
        } catch (err) {
          // ignore animation edge-cases
          swallow("runtime.adapters.waapi.site3", err);
        }
      }
    },
    revert: () => {
      animations.clear();
      baselines = new WeakMap();
      didDiscover = false;
      lastSeekTimeMs = 0;
      if (
        hookedPrototype &&
        originalAnimate &&
        installedAnimate &&
        hookedPrototype.animate === installedAnimate
      ) {
        try {
          hookedPrototype.animate = originalAnimate;
          if (hookedPrototype.__hfOriginalAnimate === originalAnimate) {
            delete hookedPrototype.__hfOriginalAnimate;
          }
        } catch (err) {
          swallow("runtime.adapters.waapi.site5", err);
        }
      }
      hookedPrototype = undefined;
      originalAnimate = undefined;
      installedAnimate = undefined;
      animateHookInstalled = false;
    },
    getInferredDurationSeconds: () => {
      let maxEndSeconds = 0;
      for (const animation of snapshotAnimations()) {
        const result = inferAnimationEndSeconds(animation);
        // Unbounded (Infinity/NaN endTime) animations are skipped here —
        // they never contribute to maxEndSeconds. A finite animation
        // elsewhere on the composition still supplies a valid duration
        // signal; only fall through to null when nothing finite was found.
        if (result.endSeconds != null) maxEndSeconds = Math.max(maxEndSeconds, result.endSeconds);
      }
      return maxEndSeconds > 0 ? maxEndSeconds : null;
    },
  };
}

window.__creativeWaapi = createWaapiAdapter();
})();
