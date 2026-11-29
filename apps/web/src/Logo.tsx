// The Horn stack mark ("horn +33%"). It takes the text color; public/bullship-mark.svg and
// public/favicon.svg are the same path.
// Next to text, the viewBox moves down so the three slabs, not the whole mark, sit in the middle of
// the box: the slabs then line up with the text and only the horn rises above (overflowing the box
// by a hair). `boxed` centres the mark's weight in a square tile such as an avatar, like
// public/favicon.svg: the viewBox moves down 4 so the slabs, not the thin horn tip, set the middle.
export function Logo({ size = 18, boxed = false }: { size?: number; boxed?: boolean }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox={boxed ? '0 4 64 64' : '0 7.7 64 64'}
      overflow="visible"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M5.79 52.42L8.19 47.62L27.02 47.62L45.86 47.62L45.80 48.02C45.72 48.65 45.11 50.36 44.56 51.50C43.38 53.98 41.95 55.55 40.02 56.49C38.50 57.23 40.45 57.16 20.82 57.19L3.39 57.21L5.79 52.42ZM5.69 44.65C5.69 44.60 6.72 42.50 7.98 39.98L10.27 35.40L31.11 35.40C49.18 35.40 51.95 35.41 51.95 35.52C51.95 36.05 51.26 38.14 50.74 39.17C49.53 41.58 48.13 43.12 46.30 44.01C44.79 44.75 46.88 44.68 25.06 44.71C11.93 44.73 5.69 44.71 5.69 44.65ZM7.83 32.36C7.85 32.33 9.00 30.01 10.38 27.23L12.89 22.15L27.56 22.15C42.25 22.15 43.21 22.14 44.94 21.85C53.11 20.50 58.43 13.83 56.44 7.44C56.36 7.16 56.30 6.91 56.32 6.89C56.37 6.84 57.20 7.60 57.63 8.09C59.72 10.53 60.94 14.59 60.61 18.05C59.99 24.52 55.93 30.59 51.14 32.18L50.55 32.38L29.17 32.40C17.42 32.42 7.81 32.40 7.83 32.36Z" />
    </svg>
  )
}
