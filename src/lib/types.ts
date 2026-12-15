export type MenuItem = {
  id: number,
  restaurant_id: number,
  name:  string,
  price_minor: number,
  stock: number | null,
  available: boolean,
  updated_at: Date
}
