// Portal chat widget — lets hotspot users message the admin with or without a session
(function () {
	'use strict';

	var API = (window.controllerApiUrl || '/api') + '/chat';
	var POLL_OPEN_MS = 3000;
	var POLL_IDLE_MS = 8000;
	var MAX_IMAGE_INPUT = 10 * 1024 * 1024;

	var identity = resolveIdentity();
	var lastId = 0;
	var unread = 0;
	var isOpen = false;
	var pollTimer = null;
	var sending = false;
	var pendingImage = null;
	var rendered = {};

	function resolveIdentity() {
		var params = new URLSearchParams(window.location.search);
		function pick(urlVal, storeKey, fallback) {
			if (urlVal) {
				try { localStorage.setItem(storeKey, urlVal); } catch (e) {}
				return urlVal;
			}
			var stored = '';
			try { stored = localStorage.getItem(storeKey) || ''; } catch (e) {}
			return stored || fallback || '';
		}
		return {
			mac: pick(params.get('mac') || '', 'chat_mac', window.mac || ''),
			ip: pick(params.get('ip') || '', 'chat_ip', window.ip || ''),
			routerId: pick(params.get('router-id') || '', 'chat_router_id', window.controllerRouterId || '')
		};
	}

	function hasIdentity() {
		return !!(identity.mac || identity.ip);
	}

	function identityQuery() {
		var q = [];
		if (identity.mac) q.push('mac=' + encodeURIComponent(identity.mac));
		if (identity.ip) q.push('ip=' + encodeURIComponent(identity.ip));
		if (identity.routerId) q.push('routerId=' + encodeURIComponent(identity.routerId));
		return q.join('&');
	}

	function identityBody() {
		return { mac: identity.mac, ip: identity.ip, routerId: identity.routerId };
	}

	function el(tag, cls, text) {
		var node = document.createElement(tag);
		if (cls) node.className = cls;
		if (text != null) node.textContent = text;
		return node;
	}

	function icon(pathD) {
		var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('viewBox', '0 0 24 24');
		var p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		p.setAttribute('d', pathD);
		svg.appendChild(p);
		return svg;
	}

	var ICONS = {
		chat: 'M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z',
		image: 'M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z',
		send: 'M2.01 21L23 12 2.01 3 2 10l15 2-15 2z'
	};

	var root, fab, badge, panel, list, textarea, sendBtn, attachBtn, fileInput, imagePreview, previewImg, previewName, errorBox, statusLine, assistLine, talkBtn, typingRow, ticketStrip;
	var aiState = 'bot';
	var TALK_TO_HUMAN_TEXT = 'Can I talk to a human staff member please?';
	/** The report this conversation became, as the server describes it. */
	var ticket = null;
	/** Last coin-slot nudge the server sent; -1 until the first poll lands. */
	var coinRefreshSeen = -1;
	var dismissedTicket = 0;
	var TICKET_WORDS = {
		open: 'with admin',
		working: 'with admin (working on it)',
		waiting_customer: 'waiting for your answer',
		resolved: 'resolved',
		closed: 'closed'
	};

	function buildUi() {
		root = el('div', 'chat-widget-root');

		fab = el('button', 'chat-fab');
		fab.type = 'button';
		fab.title = 'Chat with admin';
		fab.appendChild(icon(ICONS.chat));
		badge = el('span', 'chat-fab-badge', '0');
		fab.appendChild(badge);
		fab.addEventListener('click', togglePanel);

		panel = el('div', 'chat-panel');

		var header = el('div', 'chat-panel-header');
		var headerText = el('div');
		var title = el('h5');
		title.appendChild(icon(ICONS.chat));
		title.appendChild(document.createTextNode('Chat with Admin'));
		var status = el('span', 'chat-admin-status', 'We usually reply within a few minutes');
		statusLine = status;
		headerText.appendChild(title);
		headerText.appendChild(status);
		var closeBtn = el('button', 'chat-panel-close', '\u00d7');
		closeBtn.type = 'button';
		closeBtn.setAttribute('aria-label', 'Close chat');
		closeBtn.addEventListener('click', togglePanel);
		header.appendChild(headerText);
		header.appendChild(closeBtn);

		list = el('div', 'chat-messages');

		/*
		 * The report, if this conversation became one. It is built once and only
		 * updated by the poll: no extra request, no extra state, and the customer
		 * can always see that somebody has their complaint, even after closing the
		 * panel and coming back.
		 */
		ticketStrip = el('div', 'chat-ticket-strip');

		/*
		 * The assistant answers here, but the customer must always be one tap away
		 * from a person. The line disappears once a human owns the chat, because
		 * at that point saying "answered automatically" would be a lie.
		 */
		assistLine = el('div', 'chat-assist-line');
		assistLine.appendChild(el('span', '', 'Answered automatically. May make mistakes.'));
		talkBtn = el('button', 'chat-human-btn', 'Talk to a human');
		talkBtn.type = 'button';
		talkBtn.addEventListener('click', talkToHuman);
		assistLine.appendChild(talkBtn);

		var composer = el('div', 'chat-composer');
		imagePreview = el('div', 'chat-image-preview');
		previewImg = el('img');
		previewName = el('span');
		var removeImage = el('button', '', '\u00d7');
		removeImage.type = 'button';
		removeImage.setAttribute('aria-label', 'Remove image');
		removeImage.addEventListener('click', clearPendingImage);
		imagePreview.appendChild(previewImg);
		imagePreview.appendChild(previewName);
		imagePreview.appendChild(removeImage);

		errorBox = el('div', 'chat-error');

		var row = el('div', 'chat-input-row');
		attachBtn = el('button', 'chat-attach');
		attachBtn.type = 'button';
		attachBtn.title = 'Send an image';
		attachBtn.appendChild(icon(ICONS.image));
		attachBtn.addEventListener('click', function () { fileInput.click(); });

		fileInput = document.createElement('input');
		fileInput.type = 'file';
		fileInput.accept = 'image/png,image/jpeg,image/webp';
		fileInput.style.display = 'none';
		fileInput.addEventListener('change', handleFilePick);

		textarea = el('textarea', 'chat-textarea');
		textarea.placeholder = 'Type a message...';
		textarea.rows = 1;
		textarea.addEventListener('keydown', function (e) {
			if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault();
				send();
			}
		});
		textarea.addEventListener('input', function () {
			textarea.style.height = 'auto';
			textarea.style.height = Math.min(textarea.scrollHeight, 96) + 'px';
		});

		sendBtn = el('button', 'chat-send');
		sendBtn.type = 'button';
		sendBtn.append(icon(ICONS.send));
		sendBtn.addEventListener('click', send);

		row.appendChild(attachBtn);
		row.appendChild(textarea);
		row.appendChild(sendBtn);
		composer.appendChild(imagePreview);
		composer.appendChild(errorBox);
		composer.appendChild(row);
		composer.appendChild(fileInput);

		panel.appendChild(header);
		panel.appendChild(list);
		panel.appendChild(ticketStrip);
		panel.appendChild(assistLine);
		panel.appendChild(composer);

		var lightbox = el('div', 'chat-lightbox');
		var lightImg = el('img');
		lightbox.appendChild(lightImg);
		lightbox.addEventListener('click', function () {
			lightbox.classList.remove('open');
			lightImg.removeAttribute('src');
		});
		panel.addEventListener('click', function (e) {
			var target = e.target;
			if (target && target.tagName === 'IMG' && target.dataset.full) {
				lightImg.src = target.dataset.full;
				lightbox.classList.add('open');
			}
		});

		root.appendChild(fab);
		root.appendChild(panel);
		root.appendChild(lightbox);
		document.body.appendChild(root);

		if (!hasIdentity()) {
			textarea.disabled = true;
			attachBtn.disabled = true;
			sendBtn.disabled = true;
			textarea.placeholder = 'Device not identified';
			showError('We could not identify your device. Reopen the portal from the WiFi login page.');
		}
		setBusy(false);
	}

	function setBusy(busy) {
		sending = busy;
		sendBtn.disabled = busy || !hasIdentity();
		attachBtn.disabled = busy || !hasIdentity();
	}

	function showError(message) {
		errorBox.textContent = message;
		errorBox.classList.add('show');
		setTimeout(function () { errorBox.classList.remove('show'); }, 5000);
	}

	function togglePanel() {
		isOpen = !isOpen;
		panel.classList.toggle('open', isOpen);
		if (isOpen) {
			clearUnread();
			textarea.focus();
			poll(true);
		}
		schedulePoll();
	}

	function clearUnread() {
		unread = 0;
		renderBadge();
		if (!hasIdentity()) return;
		fetch(API + '/read', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(identityBody())
		}).catch(function () {});
	}

	function renderBadge() {
		badge.textContent = unread > 99 ? '99+' : String(unread);
		badge.classList.toggle('show', unread > 0 && !isOpen);
	}

	function schedulePoll() {
		clearTimeout(pollTimer);
		if (!hasIdentity()) return;
		pollTimer = setTimeout(function () { poll(false); }, isOpen ? POLL_OPEN_MS : POLL_IDLE_MS);
	}

	/**
	 * The assistant asked the customer to look at the coin slot.
	 *
	 * The portal page owns the coin dialog, so this file only announces it: by an
	 * event (any page may listen) and by calling the portal's own hook when it is
	 * there. The first value seen is remembered without acting - a page that
	 * loads in the middle of a conversation must not fire a stale nudge.
	 */
	function handleCoinRefresh(value) {
		var seen = parseInt(value, 10) || 0;
		if (coinRefreshSeen < 0) { coinRefreshSeen = seen; return; }
		if (seen <= coinRefreshSeen) return;
		coinRefreshSeen = seen;
		try {
			document.dispatchEvent(new CustomEvent('aircoins:coin-refresh', { detail: { count: seen } }));
		} catch (e) {}
		if (window.AircoinsPortal && typeof window.AircoinsPortal.refreshCoinStatus === 'function') {
			window.AircoinsPortal.refreshCoinStatus();
		}
	}

	function poll(force) {
		if (!hasIdentity()) return;
		var url = API + '/thread?' + identityQuery() + (lastId ? '&after=' + lastId : '');
		fetch(url, { cache: 'no-store' })
			.then(function (res) {
				if (!res.ok) throw new Error('Chat server unavailable');
				return res.json();
			})
			.then(function (data) {
				(data.messages || []).forEach(function (msg) { appendMessage(msg); });
				if (data.thread) {
					setAiState(data.thread.ai_state);
					handleCoinRefresh(data.thread.coin_refresh);
				}
				setTicket(data.ticket);
				setTyping(!!data.aiPending);
				if (isOpen) {
					if (data.unread) clearUnread();
				} else {
					unread = data.unread || 0;
					renderBadge();
				}
			})
			.catch(function () {})
			.then(schedulePoll);
	}

	function renderEmpty() {
		if (list.querySelector('.chat-msg')) return;
		list.innerHTML = '';
		list.appendChild(el('div', 'chat-empty', 'Hi! Need help with your connection? Send us a message and our admin will reply.'));
	}

	function formatTime(iso) {
		if (!iso) return '';
		var date = new Date(iso.replace(' ', 'T') + (iso.indexOf('Z') === -1 ? 'Z' : ''));
		if (isNaN(date.getTime())) return '';
		return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	}

	function appendMessage(msg) {
		if (!msg || rendered[msg.id]) return;
		rendered[msg.id] = true;
		var emptyEl = list.querySelector('.chat-empty');
		if (emptyEl) emptyEl.remove();

		var isBot = msg.sender === 'bot';
		if (isBot) setTyping(false);
		var wrap = el('div', 'chat-msg ' + (msg.sender === 'admin' ? 'admin' : isBot ? 'bot' : 'user'));
		var bubble = el('div', 'chat-bubble');
		if (msg.image_path) {
			var img = el('img');
			img.src = msg.image_path;
			img.alt = 'Chat image';
			img.dataset.full = msg.image_path;
			img.loading = 'lazy';
			bubble.appendChild(img);
		} else {
			bubble.textContent = msg.body;
		}
		/* A message that belongs to the report is marked, so "Report #12 is open"
		 * never reads like ordinary small talk from the assistant. */
		var metaInfo = parseMeta(msg.meta);
		if (metaInfo.ticket) bubble.appendChild(el('div', 'chat-ticket-tag', 'Report #' + metaInfo.ticket));
		wrap.appendChild(bubble);
		var meta = formatTime(msg.created_at);
		var who = isBot ? 'Assistant' : '';
		if (who || meta) wrap.appendChild(el('div', 'chat-meta', who && meta ? who + ' \u00b7 ' + meta : who || meta));
		list.appendChild(wrap);
		if (msg.id > lastId) lastId = msg.id;
		scrollToBottom();
	}

	function parseMeta(raw) {
		if (!raw) return {};
		try {
			var parsed = JSON.parse(raw);
			return parsed && typeof parsed === 'object' ? parsed : {};
		} catch (e) {
			return {};
		}
	}

	/**
	 * The report strip above the composer: the ticket number, what is happening
	 * to it, and - once it is resolved - the admin's own resolution, which the
	 * customer can dismiss when they have read it.
	 */
	function setTicket(next) {
		if (!ticketStrip) return;
		ticket = next || null;
		if (!ticket || !ticket.id || dismissedTicket === ticket.id) {
			ticketStrip.classList.remove('show');
			return;
		}
		var status = String(ticket.status || 'open');
		// The poll runs every few seconds; only rebuild when the report moved.
		var signature = status + '|' + String(ticket.resolution || '');
		if (ticketStrip.dataset.sig === signature && ticketStrip.classList.contains('show')) return;
		ticketStrip.dataset.sig = signature;
		ticketStrip.className = 'chat-ticket-strip show ' + status;
		ticketStrip.innerHTML = '';
		ticketStrip.appendChild(el('span', 'chat-ticket-dot'));
		var text = el('span', 'chat-ticket-text');
		text.appendChild(el('strong', '', 'Report #' + ticket.id));
		text.appendChild(document.createTextNode(' \u00b7 ' + (TICKET_WORDS[status] || status)));
		if (status === 'resolved' && ticket.resolution) {
			text.appendChild(el('div', 'chat-ticket-resolution', ticket.resolution));
		}
		ticketStrip.appendChild(text);
		if (status === 'resolved' || status === 'closed') {
			var close = el('button', 'chat-ticket-dismiss', '\u00d7');
			close.type = 'button';
			close.setAttribute('aria-label', 'Dismiss');
			close.addEventListener('click', function () {
				dismissedTicket = ticket.id;
				ticketStrip.classList.remove('show');
			});
			ticketStrip.appendChild(close);
		}
	}

	/** Same state words the panel shows, reduced to what a customer needs. */
	function setAiState(state) {
		aiState = state || 'bot';
		var auto = aiState === 'bot';
		if (statusLine) {
			statusLine.textContent = auto
				? 'Assistant replies instantly \u00b7 ask for a human anytime'
				: 'A staff member will reply here';
		}
		if (assistLine) assistLine.classList.toggle('hide', !auto);
	}

	/* Three dots while a reply is being written, so the customer waits instead
	 * of sending the same question again. */
	function setTyping(show) {
		if (!list) return;
		if (show) {
			if (!typingRow) {
				typingRow = el('div', 'chat-msg bot chat-typing');
				var bubble = el('div', 'chat-bubble');
				var dots = el('div', 'chat-dots');
				dots.appendChild(el('span'));
				dots.appendChild(el('span'));
				dots.appendChild(el('span'));
				bubble.appendChild(dots);
				bubble.setAttribute('aria-label', 'Assistant is typing');
				typingRow.appendChild(bubble);
			}
			if (!typingRow.parentNode) {
				list.appendChild(typingRow);
				scrollToBottom();
			}
			return;
		}
		if (typingRow && typingRow.parentNode) typingRow.parentNode.removeChild(typingRow);
	}

	/**
	 * One tap to a person. It sends the request as an ordinary customer message
	 * on purpose: the chat service already recognises "talk to a human", stops
	 * the assistant and raises the conversation for the admin, so the widget
	 * needs no privileged route of its own.
	 */
	function talkToHuman() {
		if (!hasIdentity() || sending) return;
		postText(TALK_TO_HUMAN_TEXT);
	}

	function scrollToBottom() {
		list.scrollTop = list.scrollHeight;
	}

	function send() {
		if (!hasIdentity()) return;
		if (pendingImage) {
			sendImage();
			return;
		}
		var text = textarea.value.trim();
		if (!text || sending) return;
		postText(text);
	}

	function postText(text) {
		setBusy(true);
		fetch(API + '/messages', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(Object.assign(identityBody(), { body: text }))
		})
			.then(function (res) {
				return res.json().then(function (data) {
					if (!res.ok) throw new Error(data.error || 'Message failed to send');
					return data;
				});
			})
			.then(function (data) {
				textarea.value = '';
				textarea.style.height = 'auto';
				if (data.message) appendMessage(data.message);
			})
			.catch(function (error) { showError(error.message || 'Message failed to send'); })
			.then(function () { setBusy(false); });
	}

	function handleFilePick(e) {
		var file = e.target.files && e.target.files[0];
		fileInput.value = '';
		if (!file) return;
		if (file.size > MAX_IMAGE_INPUT) {
			showError('Image is too large (max 10MB)');
			return;
		}
		compressImage(file)
			.then(function (blob) {
				pendingImage = blob;
				var url = URL.createObjectURL(blob);
				if (previewImg.dataset.url) URL.revokeObjectURL(previewImg.dataset.url);
				previewImg.dataset.url = url;
				previewImg.src = url;
				previewName.textContent = 'Image ready — tap send';
				imagePreview.classList.add('show');
			})
			.catch(function () { showError('Could not read that image'); });
	}

	function compressImage(file) {
		return new Promise(function (resolve, reject) {
			var reader = new FileReader();
			reader.onerror = function () { reject(new Error('read failed')); };
			reader.onload = function () {
				var img = new Image();
				img.onerror = function () { reject(new Error('decode failed')); };
				img.onload = function () {
					var maxSide = 1280;
					var scale = Math.min(1, maxSide / Math.max(img.width, img.height));
					var canvas = document.createElement('canvas');
					canvas.width = Math.max(1, Math.round(img.width * scale));
					canvas.height = Math.max(1, Math.round(img.height * scale));
					var ctx = canvas.getContext('2d');
					ctx.fillStyle = '#ffffff';
					ctx.fillRect(0, 0, canvas.width, canvas.height);
					ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
					canvas.toBlob(function (blob) {
						if (blob) resolve(blob);
						else reject(new Error('encode failed'));
					}, 'image/jpeg', 0.85);
				};
				img.src = reader.result;
			};
			reader.readAsDataURL(file);
		});
	}

	function clearPendingImage() {
		pendingImage = null;
		imagePreview.classList.remove('show');
		if (previewImg.dataset.url) {
			URL.revokeObjectURL(previewImg.dataset.url);
			delete previewImg.dataset.url;
		}
		previewImg.removeAttribute('src');
	}

	function sendImage() {
		if (!pendingImage || sending) return;
		setBusy(true);
		fetch(API + '/messages/image?' + identityQuery(), {
			method: 'POST',
			headers: { 'Content-Type': 'image/jpeg' },
			body: pendingImage
		})
			.then(function (res) {
				return res.json().then(function (data) {
					if (!res.ok) throw new Error(data.error || 'Image failed to send');
					return data;
				});
			})
			.then(function (data) {
				clearPendingImage();
				if (data.message) appendMessage(data.message);
			})
			.catch(function (error) { showError(error.message || 'Image failed to send'); })
			.then(function () { setBusy(false); });
	}

	function init() {
		if (document.getElementById('chatWidgetRoot')) return;
		buildUi();
		root.id = 'chatWidgetRoot';
		renderEmpty();
		poll(false);
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', init);
	} else {
		init();
	}
})();
