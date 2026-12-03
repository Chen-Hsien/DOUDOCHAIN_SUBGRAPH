import { Address, BigInt, Bytes } from "@graphprotocol/graph-ts";
import {
  CollectionBookDeposit,
  NewTicketStatus,
  WalletPrizeSeries
} from "../generated/schema";
import { uintKey } from "./fixed-probability-ids";

// Equal-width unsigned integers preserve numeric tuple order in a Graph string cursor.
export function prizeOrder(series: BigInt, token: BigInt): string {
  return uintKey(series) + ":" + uintKey(token);
}

export function movePrize(
  previous: string | null,
  asset: Bytes,
  owner: Bytes,
  series: BigInt
): string | null {
  let next = owner.equals(Address.zero())
    ? ""
    : asset.toHexString() + ":" + owner.toHexString() + ":" + series.toString();
  if (previous !== null && previous == next) return previous;
  if (previous !== null) {
    let old = WalletPrizeSeries.load(previous!);
    assert(old != null && old!.count > 0, "Invalid wallet prize count");
    old!.count -= 1;
    old!.save();
  }
  if (next == "") return null;
  let group = WalletPrizeSeries.load(next);
  if (group == null) {
    group = new WalletPrizeSeries(next);
    group.owner = owner;
    group.count = 0;
  }
  group.count += 1;
  group.save();
  return next;
}

export function syncCorePrize(ticket: NewTicketStatus): void {
  let asset = ticket.assetContract;
  if (asset === null) return;
  let owner = ticket.tokenOwner;
  let depositId = ticket.prizeDeposit;
  if (depositId !== null) {
    let deposit = CollectionBookDeposit.load(depositId);
    if (deposit != null && deposit.deposited) owner = deposit.user;
  }
  ticket.prizeOrder = prizeOrder(ticket.seriesID, ticket.tokenID);
  ticket.prizeSeries = movePrize(
    ticket.prizeSeries,
    asset,
    owner,
    ticket.seriesID
  );
}

export function syncDepositedPrize(deposit: CollectionBookDeposit): void {
  let ticket = NewTicketStatus.load(Bytes.fromUTF8(deposit.tokenId.toString()));
  if (
    ticket != null &&
    ticket.assetContract !== null &&
    ticket.assetContract!.equals(deposit.sourceContract)
  ) {
    if (deposit.deposited) ticket.prizeDeposit = deposit.id;
    else if (
      ticket.prizeDeposit !== null &&
      ticket.prizeDeposit!.equals(deposit.id)
    )
      ticket.prizeDeposit = null;
    syncCorePrize(ticket);
    ticket.save();
  }
}
