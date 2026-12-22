// Reads quantities typed into an order form.

export function parseQuantity(text) {
  const quantity = parseInt(text, 10);
  return Number.isNaN(quantity) ? 0 : quantity;
}

export function isEmptyOrder(count) {
  return count === "0";
}
