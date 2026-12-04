/*
 * What the shop knows about itself.
 *
 * Two lists live here because they change for the same reason - the shop's
 * services change - and because both are customer-facing prose, not logic:
 *
 *   SHOP_SERVICES   what this shop sells and how each thing works. It rides in
 *                   every prompt, so the responder can explain a PPPoE plan or
 *                   the wallet even when no help article matches the words the
 *                   customer used.
 *   SUPPORT_KB_SEED the starting help articles. Seeded once by title; an article
 *                   the operator edits in the panel is never overwritten.
 *
 * Nothing here imports the database, so it stays a plain data module.
 */

/**
 * The catalogue the responder always carries.
 *
 * Keep each line a fact a staff member would state out loud: no product names
 * from the panel's admin side, no internal limits, no wording a customer cannot
 * act on. The model rephrases these in the customer's own language.
 */
export const SHOP_SERVICES: string[] = [
  'Internet time is sold three ways: coins dropped into the coin machine, a printed voucher code, or an online payment (GCash or Maya) inside the portal. A wallet balance is a fourth way for customers who load one.',
  'Hotspot WiFi: after paying, the customer presses CONNECT on the portal. Paid minutes run down while the device is online; when the phone leaves the WiFi the session pauses by itself so the paid time is not wasted, and RESUME brings it back.',
  'The same paid time follows the phone between the shop\'s WiFi access points. If it does not come back after moving, staff can restore it to the new connection.',
  'Piso PC (cafe): a Windows desktop is rented by the minute. The shop\'s agent locks the screen when the paid time ends and the leftover time stays on that machine for the next coin.',
  'Sub-vendo coin machines: some machines on the shop network are coin-only vendos. INSERT COIN on the portal talks to the machine beside the customer, and each machine can have its own rate.',
  'Coins a machine takes while nobody is signed in are not lost: the front desk can check that machine and move the credit to the phone that complains, because the pesos were already paid.',
  'Wallet: a saved balance topped up with coins on the portal and used to buy time on any device after signing in with the wallet email and password. The balance is money in the shop, not cash - it is not withdrawn in cash.',
  'Voucher: a code sold or printed by the shop, entered once on the portal, usable once and only before its expiry date.',
  'Free trial: one per device per day. A second request on the same device is refused until the next day.',
  'PPPoE home subscription: a monthly line installed at the customer\'s house, sold as a plan (speed and price) with its own PPPoE username and password for the home modem. Postpaid accounts are due on the shop\'s monthly cut-off date and keep working during the grace days; prepaid accounts run a cycle from the day they paid. An unpaid line is moved to a cut-off state - slow or no internet - and comes back once the payment is recorded.',
  'The portal also shows the device\'s time left, the pause and resume buttons, the voucher box, the wallet, and this chat. Staff use the same chat from the shop side, so a customer can always ask for a person.',
];

/**
 * Starting help articles.
 *
 * `keywords` is what makes an article findable: it carries the Tagalog and
 * Taglish words a customer actually types next to the English ones.
 */
export const SUPPORT_KB_SEED: Array<{ title: string; keywords: string; answer: string; lang: string }> = [
  {
    title: 'How to get online on the shop WiFi',
    keywords: 'connect wifi portal first time paano magconnect mag connect browser open login start bagong customer',
    answer: 'Connect to the shop WiFi and let the portal page open by itself. Choose how to pay - drop coins at the machine, enter a voucher code, pay online, or use the wallet balance - then press CONNECT and the countdown starts. If the portal does not open, type the shop portal address in the browser or turn the WiFi off and on.',
    lang: 'auto',
  },
  {
    title: 'No internet after paying',
    keywords: 'internet connect connection paid bayad wala hindi makaconnect browse load page',
    answer: 'Ask the customer to open the shop WiFi again and press CONNECT on the portal. If the portal already shows time left, have them tap RESUME. If the time left shows zero, the paid time was used up and a new load is needed.',
    lang: 'auto',
  },
  {
    title: 'Session paused automatically',
    keywords: 'pause paused nakatigil nawala oras stop freeze resume',
    answer: 'A session pauses by itself when the phone drops off the WiFi, so the paid time is not wasted. Opening the portal again and pressing RESUME brings the time back.',
    lang: 'auto',
  },
  {
    title: 'Time disappeared after moving to another access point',
    keywords: 'time disappeared nawala oras lipat roam another ssid transfer moved lumipat',
    answer: 'When the phone moves to another WiFi access point in the shop the session has to be restored to the new connection. The portal restores it by itself on the next refresh; if it does not, staff can re-send the time to the router.',
    lang: 'auto',
  },
  {
    title: 'Coin was inserted but not counted',
    keywords: 'coin coins barya piso hulog slot not counted hindi pumasok bayad machine',
    answer: 'Coins are counted by the machine the customer is standing next to. If a coin did not register, the customer should not drop more coins; staff will check the machine counter and credit what was dropped.',
    lang: 'auto',
  },
  {
    title: 'INSERT COIN says busy or offline',
    keywords: 'insert coin busy offline machine vendo slot not working unavailable error',
    answer: 'INSERT COIN is busy while another customer is still using that machine slot, and offline when the machine has stopped reporting. Waiting for the slot to clear, or moving to another machine on the same network, usually fixes it.',
    lang: 'auto',
  },
  {
    title: 'Coin machine beside me is not accepting coins',
    keywords: 'machine vendo aircoins coin acceptor refuses stuck not accepting beside offline',
    answer: 'INSERT COIN talks to the coin machine on the customer network. If the machine takes the coin but nothing arrives, or it refuses coins, the customer should stop dropping coins; staff will check that machine and credit what was really inserted.',
    lang: 'auto',
  },
  {
    title: 'Coins inserted but no time added',
    keywords: 'coin not credited walang oras hindi pumasok barya missing time claim unassigned no load',
    answer: 'When coins went into the machine but no time appeared, the machine took them with nobody to credit, and the front desk can move that credit to the customer\'s own device: it looks for an unassigned credit from the last few minutes at the machine on their network and credits it straight away. If the credit was already claimed or none is found, staff will check the coin box counter, and the customer should not drop more coins.',
    lang: 'auto',
  },
  {
    title: 'How to use a voucher code',
    keywords: 'voucher code redeem enter paano gamitin code gumana how to use',
    answer: 'Type the code exactly as printed, with no spaces, in the voucher box on the portal and press REDEEM. After the code is accepted, press CONNECT to start the time.',
    lang: 'auto',
  },
  {
    title: 'Voucher code is rejected or already used',
    keywords: 'voucher invalid expired used na nagamit refused ayaw tumanggap rejected code error',
    answer: 'A code is refused when it was already used, when it has expired, or when a character was typed wrong. Check the code again; if it still refuses, staff will check in the panel who used it and when, so the customer should not buy a second code yet.',
    lang: 'auto',
  },
  {
    title: 'Free trial already used today',
    keywords: 'trial free libre try subok used na gamit one per day',
    answer: 'The free trial is one per device per day. A second request on the same device or the same connection is refused until the next day, and a voucher is the way to continue today.',
    lang: 'auto',
  },
  {
    title: 'Connection is slow',
    keywords: 'slow mabagal lag buffering video streaming speed',
    answer: 'Speed depends on the plan the customer bought and on how many devices are connected at once. Disconnecting unused phones and moving closer to the access point usually helps; if it stays slow, staff will check the network.',
    lang: 'auto',
  },
  {
    title: 'Still on the login page after paying',
    keywords: 'login page stuck portal redirect captive cannot open wifi sign in',
    answer: 'The phone keeps showing the login page when it is still holding the old WiFi session. Turning the WiFi off and on, or opening the portal again, refreshes it; the panel still has the paid time and it is not lost.',
    lang: 'auto',
  },
  {
    title: 'Wallet: how to top up and pay with it',
    keywords: 'wallet top up topup load balance sign in email convert pay coin add money',
    answer: 'Sign in to the wallet on the portal with the wallet email and password. To top up, choose TOP UP and drop coins in the machine shown on the screen; the coins are added to the balance. To buy time, choose how much to convert and press PAY - the minutes land on this device, and the rest of the balance stays for the next visit.',
    lang: 'auto',
  },
  {
    title: 'Wallet balance did not change after inserting coins',
    keywords: 'wallet balance not updated hindi nadagdag coins topup pending waiting stuck',
    answer: 'A wallet top-up opens a session on the coin machine: the coins are counted when the machine settles that session, which can take a few seconds. If the balance still does not move, the customer should not drop more coins - staff will check the machine counter and the top-up session and credit what was inserted.',
    lang: 'auto',
  },
  {
    title: 'Wallet password or signing in on another device',
    keywords: 'wallet password forgot reset new phone another device login cannot sign in locked',
    answer: 'A wallet password is reset only from a device that has already signed in to that wallet: use FORGOT PASSWORD on the portal and the reset code arrives in this chat. A brand new phone cannot reset it alone - staff will verify the account first.',
    lang: 'auto',
  },
  {
    title: 'Paid online but no time yet',
    keywords: 'gcash maya online payment paid pending reference receipt no time hindi pumasok bayad e-wallet',
    answer: 'An online payment shows as pending until the provider confirms it, usually within a few minutes. Keep the reference number. If the money was taken and no time arrived, staff will check that reference and add the time - the customer should not pay twice.',
    lang: 'auto',
  },
  {
    title: 'Piso PC time ran out or the screen locked',
    keywords: 'piso pc computer desktop locked screen timer minutes rent agent lock',
    answer: 'The piso PC is sold by the minute and the shop agent locks the screen when the paid time ends. Leftover time stays on that machine, so the next coin continues from it. If the screen locks while time is still showing, staff will check that machine.',
    lang: 'auto',
  },
  {
    title: 'PPPoE home internet: what it is and how to apply',
    keywords: 'pppoe home subscription install apply plan monthly line house internet fiber dsl',
    answer: 'The home PPPoE subscription is a monthly line installed at the customer\'s house, sold as a plan with a speed and a price, with its own PPPoE username and password for the home modem. To apply, staff will check which plans cover the address and schedule the installation.',
    lang: 'auto',
  },
  {
    title: 'PPPoE billing, due date and cut-off',
    keywords: 'pppoe bill billing due date cut off cutoff disconnect unpaid grace monthly payment renew',
    answer: 'A PPPoE bill follows the shop\'s monthly cut-off date. Postpaid accounts are due on that date and keep working during the grace days; prepaid accounts run a cycle from the day they paid. When a bill is not settled the line moves to the cut-off state - slow or no internet - and it comes back as soon as the payment is recorded.',
    lang: 'auto',
  },
  {
    title: 'PPPoE paid but still no internet',
    keywords: 'pppoe paid but no internet offline reconnect modem restart still down',
    answer: 'Once a PPPoE payment is recorded the account is moved back to its normal plan and the home modem reconnects by itself within a minute or two. If it stays offline, restart the modem; if it still does not come back, staff will check the account status and the line.',
    lang: 'auto',
  },
  {
    title: 'PPPoE username or password forgotten',
    keywords: 'pppoe username password forgot lost login credential install slip',
    answer: 'The PPPoE username and password are on the installation slip. If they are lost, staff will verify the account holder first and then give the login again - it is never handed out in chat to whoever asks.',
    lang: 'auto',
  },
  {
    title: 'Device blocked on the shop network',
    keywords: 'blocked block banned device not allowed tethering share hotspot policy disabled',
    answer: 'A device can be blocked by the shop\'s network policy, for example when a phone shares the connection to other devices. Paid time is not lost. Staff will check why the device was blocked and unblock it when it is allowed.',
    lang: 'auto',
  },
  {
    title: 'New phone, old paid time',
    keywords: 'new phone another device change phone time missing transfer sim old device',
    answer: 'Paid time belongs to the device that bought it, so moving the SIM or the account to a new phone does not carry the time across; the wallet balance is the part that follows the account. Staff will check the old device if time seems missing.',
    lang: 'auto',
  },
  {
    title: 'Refund, receipt or complaint',
    keywords: 'refund receipt complaint reklamo pera return money back owner resibo',
    answer: 'Refunds are decided by the shop owner, not by the assistant. Staff will review the records of this device and answer here in the chat; a photo of the receipt or the payment reference helps.',
    lang: 'auto',
  },
];
