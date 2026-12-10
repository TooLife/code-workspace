import { fireEvent, screen } from "@testing-library/react";

export function chooseUpcomingDay() {
  const today = new Date();
  const next = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  const iso = [
    next.getFullYear(),
    String(next.getMonth() + 1).padStart(2, "0"),
    String(next.getDate()).padStart(2, "0"),
  ].join("-");
  if (next.getMonth() !== today.getMonth() || next.getFullYear() !== today.getFullYear()) {
    fireEvent.click(screen.getByRole("button", { name: "下个月" }));
  }
  fireEvent.click(screen.getByRole("button", { name: new RegExp("^" + iso) }));
  return iso;
}
