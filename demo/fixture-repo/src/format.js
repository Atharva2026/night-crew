// Turns user input and numbers into display text.

export function toCents(text) {
  const dollars = parseFloat(text);
  return Math.round(dollars * 100);
}

export function describeStock(count) {
  if (count === "none") {
    return "out of stock";
  }
  return `${count} in stock`;
}
