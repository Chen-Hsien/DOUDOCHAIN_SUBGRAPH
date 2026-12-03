import {
  afterEach,
  assert,
  clearStore,
  test
} from "matchstick-as/assembly/index";
import { Address, BigInt, Bytes } from "@graphprotocol/graph-ts";
import { NewTicketStatus, CollectionBookDeposit } from "../generated/schema";
import { handleNewTicketStatus } from "../src/ichichain";
import { createNewTicketStatusEvent } from "./doudochain-utils";
import {
  syncCorePrize,
  syncDepositedPrize,
  prizeOrder
} from "../src/wallet-prize-series";
afterEach(() => {
  clearStore();
});
test("locks retain the depositor and exact series count through custody transfers and withdrawals", () => {
  const owner = Address.fromString(
    "0x1111111111111111111111111111111111111111"
  );
  const book = Address.fromString("0x2222222222222222222222222222222222222222");
  const token = BigInt.fromI32(91),
    series = BigInt.fromI32(12);
  const e = createNewTicketStatusEvent(
    token,
    series,
    BigInt.zero(),
    false,
    false,
    owner,
    1
  );
  handleNewTicketStatus(e);
  handleNewTicketStatus(e);
  let ticket = NewTicketStatus.load(Bytes.fromUTF8("91"))!;
  let group = e.address.toHexString() + ":" + owner.toHexString() + ":12";
  assert.fieldEquals("WalletPrizeSeries", group, "count", "1");
  assert.fieldEquals(
    "NewTicketStatus",
    ticket.id.toHexString(),
    "prizeOrder",
    prizeOrder(series, token)
  );
  const dep = new CollectionBookDeposit(Bytes.fromUTF8("deposit"));
  dep.sourceContract = e.address;
  dep.tokenId = token;
  dep.book = Bytes.fromUTF8("book");
  dep.user = owner;
  dep.slotIndex = BigInt.zero();
  dep.blockNumber = BigInt.fromI32(1);
  dep.blockTimestamp = BigInt.fromI32(1);
  dep.transactionHash = e.transaction.hash;
  dep.deposited = true;
  dep.save();
  ticket.tokenOwner = book;
  syncCorePrize(ticket);
  ticket.save();
  syncDepositedPrize(dep);
  assert.fieldEquals("WalletPrizeSeries", group, "count", "1");
  assert.fieldEquals(
    "NewTicketStatus",
    ticket.id.toHexString(),
    "prizeDeposit",
    dep.id.toHexString()
  );
  dep.deposited = false;
  dep.save();
  syncDepositedPrize(dep);
  ticket = NewTicketStatus.load(ticket.id)!;
  ticket.tokenOwner = owner;
  syncCorePrize(ticket);
  ticket.save();
  assert.fieldEquals("WalletPrizeSeries", group, "count", "1");
  assert.assertTrue(ticket.prizeDeposit === null);
});
