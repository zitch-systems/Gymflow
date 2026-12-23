/** How many things are waiting behind a menu item. */
export function NavCount({ count }: { count: number }) {
  if (count < 1) return null;
  return (
    <span
      className="gf-badge gf-badge-warning"
      style={{ marginLeft: 'auto', padding: '2px 7px', fontSize: '0.7rem', minWidth: 20, textAlign: 'center' }}
    >
      {count > 99 ? '99+' : count}<span className="sr-only"> waiting</span>
    </span>
  );
}
