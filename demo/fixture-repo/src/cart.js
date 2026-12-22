// Small helpers over the items in a shopping cart.

export function firstItem(items) {
  let first;
  for (const item of items) {
    first = item;
    break;
  }
  return first;
}

class CartEvent {
  constructor(item) {
    this.item = item;
  }
}

export function addItem(items, item) {
  new CartEvent(item);
  return [...items, item];
}
