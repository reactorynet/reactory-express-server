import MenuModel from '../Menu';

const storedEntries = (entries: Record<string, unknown>[]): any[] => {
  const menu = new MenuModel({ key: 'test-menu-appearance', target: 'top-center', entries } as any);
  return (menu.toObject() as any).entries;
};

describe('menu entry appearance', () => {
  it('stores the picture, style and screen-size styles of an entry', () => {
    const entry = {
      title: 'Cart',
      link: '/cart',
      icon: 'shopping_cart',
      image: 'https://cdn.example.com/cart.png',
      sx: { color: 'primary.main', '&:hover': { opacity: 0.8 } },
      viewports: [
        { sizes: ['mobile'], sx: { fontSize: 12 } },
        { minWidth: 600, maxWidth: 899, sx: { px: 1 } },
      ],
    };
    const [stored] = storedEntries([entry]);

    expect(stored).toMatchObject(entry);
    expect(stored.viewports[0]).not.toHaveProperty('_id');
  });

  it('keeps the appearance of nested entries', () => {
    const [stored] = storedEntries([{
      title: 'Shop',
      items: [{ title: 'Sale', sx: { color: 'error.main' }, viewports: [{ sizes: ['xs'], sx: { display: 'none' } }] }],
    }]);

    expect(stored.items[0].sx).toEqual({ color: 'error.main' });
    expect(stored.items[0].viewports).toEqual([{ sizes: ['xs'], sx: { display: 'none' } }]);
  });

  it('adds no screen-size styles to an entry that has none', () => {
    const [stored] = storedEntries([{ title: 'Home', link: '/' }]);
    expect(stored.viewports).toBeUndefined();
    expect(stored.sx).toBeUndefined();
  });
});
