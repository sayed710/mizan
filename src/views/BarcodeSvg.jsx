import { code128 } from '../code128.js';

const QUIET_ZONE = 10; // modules of white either side, which a scanner needs

/** A Code 128 barcode, or nothing for a value the code cannot hold. */
export function BarcodeSvg({ value, height = 44 }) {
  const widths = code128(value);
  if (!widths) return null;
  let x = QUIET_ZONE;
  const bars = [];
  widths.forEach((w, i) => { if (i % 2 === 0) bars.push(<rect key={x} x={x} y="0" width={w} height={height} fill="#000" />); x += w; });
  return (
    <svg viewBox={`0 0 ${x + QUIET_ZONE} ${height}`} height={height} role="img" aria-label={value} preserveAspectRatio="none" shapeRendering="crispEdges">
      <rect width="100%" height="100%" fill="#fff" />{bars}
    </svg>
  );
}
