interface BrandGlyphProps {
  className?: string;
}

export function BrandGlyph({ className = "brand-mark" }: BrandGlyphProps) {
  return (
    <div className={`${className} brand-glyph`} title="SpagheDAG" aria-label="SpagheDAG">
      <svg viewBox="0 0 40 40" role="img" aria-hidden="true">
        <path d="M8 11.5c6.5-6 12.5 6.5 19.5.5 5-4.3 8.2 2.6 3.7 6.7-5 4.6-17.2-6.2-22.8.8-4.9 6.1 3.9 14.5 10.3 7.3 4 1.7 7.4 4 11.3 2.6" />
        <circle cx="8" cy="11.5" r="3" />
        <circle cx="31.2" cy="18.7" r="3" />
        <circle cx="32" cy="33.2" r="3" />
      </svg>
    </div>
  );
}
