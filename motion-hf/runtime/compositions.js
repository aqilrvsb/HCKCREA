// Compositions a Laju v2 page can draw. MotionEdit / MotionAd are the very
// same components the Remotion renderer uses (motion/src), compiled against
// the shim; props contract = motion/src/types.ts.
import { MotionEdit } from "../../motion/src/MotionEdit";
import { MotionEditPro } from "../overrides/MotionEditPro.tsx";
import { MotionAd } from "../../motion/src/MotionAd";
import { Probe } from "../experiment/Probe.tsx";
import { MotionRef } from "../overrides/refStyle.tsx";

export const COMPOSITIONS = {
  // Laju v2 renders the Pro edit; the plain Laju template stays available for A/B
  MotionEdit: MotionEditPro,
  MotionEditClassic: MotionEdit,
  MotionAd,
  // "🎯 Tiru Gaya": a reference video's style (lib/motion-ref.ts RefDoc) over the client's video
  MotionRef,
  Probe,
};
