/**
 * NeoCMS administration client.
 *
 * The public page is loaded into a same-origin iframe, edited in memory, and only written to disk
 * through authenticated API calls. Keeping that distinction explicit prevents a modal's Save
 * button from accidentally becoming a rather enthusiastic Publish button.
 */
(function ($) {
    'use strict';

    // References to the active iframe document and currently selected editable element.
    let iframeDoc = null;
    let currentElement = null;
    let currentImage = null;

    // Dirty state protects unpublished browser changes from accidental navigation.
    let dirty = false;

    // Permissions are replaced by the authoritative dashboard response after initialisation.
    let permissions = {draft: true, publish: false, schedule: false, manage: false};

    // Remember offered drafts so an iframe rewrite does not prompt for the same draft twice.
    const loadedDrafts = new Set();

    // True once the page shown has been saved as a server-side draft (cleared by any navigation).
    let draftSaved = false;

    // Path of the page shown in the preview. Writing a draft into the frame (document.open) makes the frame's own URL
    // become the admin page's, so the real page path is captured when the page loads instead.
    let framePath = '/';

    // Set while a saved draft is written into the preview, so its load event is not treated as navigation.
    let writingDraft = false;

    // URL of a preview page that was reloaded to bypass the browser cache; its next load is the fresh one.
    let revalidatedHref = null;

    // Server-rendered values keep selectors and mutating requests aligned with configuration.
    const csrfToken = $('meta[name="csrf-token"]').attr('content') || '';
    const editableClass = $('meta[name="neo-editable-class"]').attr('content') || 'editable';
    const editableSelector = '.' + editableClass;
    // Toolbar buttons the welcome guide's data-neo-open shortcuts may trigger; anything else is ignored.
    const WELCOME_SHORTCUTS = ['selectPage', 'mediaButton', 'dashboardButton', 'usersButton', 'menusButton', 'siteScanButton', 'mediaScanButton'];
    // A styled box standing in for a photo: role="img" on something other than an <img> or <svg>.
    const placeholderSelector = '[role="img"]:not(img):not(svg):not([aria-hidden="true"])';
    // URL prefix of the site root (empty at a domain root, "/neocms" for http://localhost/neocms/).
    const basePath = $('meta[name="neo-base-path"]').attr('content') || '';

    // Initialise controls after the administration document is ready.
    $(function () {
        initialiseDialogs();
        bindToolbar();
        loadDashboard(false);
        $('#frameContainer').on('load', initialiseFrame);
        // The welcome page may finish loading before this handler exists, so draw the empty-state bar now.
        updateUrl();

        // Browsers display their own standard warning text for beforeunload events.
        window.addEventListener('beforeunload', function (event) {
            if (dirty) {
                event.preventDefault();
                event.returnValue = '';
            }
        });
    });

    /**
     * Call one controller action and convert failed JSON responses into ordinary Error objects.
     * POST requests automatically include the session CSRF token.
     */
    function api(action, data, method) {
        const payload = Object.assign({}, data || {}, {action: action});
        if ((method || 'GET') === 'POST') {
            payload.csrf_token = csrfToken;
        }
        return $.ajax({url: basePath + '/cms/controller/', method: method || 'GET', data: payload, dataType: 'json'})
            .catch(function (xhr) {
                const response = xhr.responseJSON || {};
                throw new Error(response.error || 'The CMS request failed');
            });
    }

    /** Latest response from the users action. */
    let usersData = null;

    /** Configure all jQuery UI dialogues once, leaving individual workflows to populate them. */
    function initialiseDialogs() {
        $('.cms-dialog, #fileListDialog').hide();
        $('.cms-dialog, #fileListDialog').not('#editModal').each(function () {
            $(this).dialog({autoOpen: false, modal: true, width: Math.min(760, window.innerWidth - 30)});
        });
        // The page list is a wide table, so it gets a wider dialogue than the other tools.
        $('#fileListDialog').dialog('option', 'width', Math.min(1000, window.innerWidth - 30));
        $('#fileListDialog').dialog('option', 'maxHeight', Math.round(window.innerHeight * 0.92));
        $('#editModal').dialog({
            autoOpen: false,
            modal: true,
            width: Math.min(1200, window.innerWidth - 30),
            open: initialiseEditor,
            close: destroyEditor
        });
    }

    /** Connect toolbar controls and forms to their workflow handlers. */
    function bindToolbar() {
        // The logo returns the preview to the welcome guide, with the same unsaved-change protection as page links.
        $('#homeButton').on('click', function () {
            if (dirty && !window.confirm('Leave this page and discard unpublished changes?')) return;
            dirty = false;
            $('#frameContainer').attr('src', 'welcome.html');
        });
        $('#dashboardButton').on('click', function () { loadDashboard(true); });
        $('#selectPage').on('click', openPages);
        $('#mediaButton').on('click', function () { openMedia(); });
        $('#mediaUploadButton').on('click', function () { $('#mediaFile').trigger('click'); });
        $('#mediaFile').on('change', function () { const files = Array.from(this.files); this.value = ''; if (files.length) uploadMedia(files); });
        $('#seoButton').on('click', openSeo);
        $('#moreButton').on('click', function () { $('#toolsDialog').dialog('open'); });
        $('#revisionsButton').on('click', openRevisions);
        $('#accessibilityButton').on('click', runAccessibilityCheck);
        $('#sharedButton').on('click', openShared);
        $('#menusButton').on('click', openMenus);
        $('#siteScanButton').on('click', openSiteScan);
        $('#mediaScanButton').on('click', openMediaScan);
        $('#usersButton').on('click', openUsers);
        bindUsers();
        $('#siteScanApply').on('click', applySiteScan);
        $('#imageForm').on('submit', applyImage);
        $('#imageReplace').on('click', replaceImage);
        $('#imageSrc').on('input', showImagePreview);
        $('#seoForm').on('submit', applySeo);
        $('#scheduleForm').on('submit', schedulePage);
        $('#sharedForm').on('submit', saveShared);
        $('#menuForm').on('submit', saveMenu);
        $('#menuScanButton').on('click', scanForNavigation);
        $('#newPageForm').on('submit', createPage);
        $('#newPageForm').on('click', '.step-next', function () { stepNewPage(1); });
        $('#newPageForm').on('click', '.step-back', function () { stepNewPage(-1); });
        $('#pageSearch').on('input', filterPages);
        $('#logoutButton').on('click', logout);
        $('#closeEditorBtn').on('click', function () { $('#editModal').dialog('close'); });
        // Page-level actions in the top bar reuse the same workflows as the editor's buttons. saveDraft() is wrapped so
        // the click event is not passed in as its optional message.
        $('#topSave').on('click', function () { saveDraft(); });
        $('#topPublish').on('click', function () { publishPage(); });
        $('#topSchedule').on('click', openSchedule);
        $('.viewport-button').on('click', function () {
            $('#frameContainer').css({width: $(this).data('width'), margin: '0 auto'});
            $('.viewport-button').removeClass('active').attr('aria-pressed', 'false');
            $(this).addClass('active').attr('aria-pressed', 'true');
        });
    }

    /**
     * Bind editing behaviour whenever the preview iframe loads a page.
     * Namespaced events are removed first so repeated navigation cannot multiply handlers.
     */
    function initialiseFrame() {
        const iframe = document.getElementById('frameContainer');
        // Static pages carry no cache headers, so a browser may reuse a stale copy (for example after the whole site was
        // replaced). Reload each newly opened page once, which revalidates it; skip when edits would be discarded.
        const href = iframe.contentWindow.location.href;
        // The load caused by writing a saved draft into the frame is not a navigation: keep the draft's content and state.
        const draftWrite = writingDraft;
        writingDraft = false;
        if (!dirty && !draftWrite && href !== 'about:blank' && revalidatedHref !== href) {
            revalidatedHref = href;
            iframe.contentWindow.location.reload();
            return;
        }
        revalidatedHref = null;
        // about:blank is only ever our own draft surface, so it must not reset the page path or draft state.
        if (!draftWrite && href !== 'about:blank') {
            draftSaved = false;
            framePath = iframe.contentWindow.location.pathname;
        }
        iframeDoc = iframe.contentDocument || iframe.contentWindow.document;
        currentElement = null;

        $(iframeDoc).off('.neocms');
        // Editable regions open TinyMCE; generated block controls retain their own click behaviour.
        $(iframeDoc).on('click.neocms', editableSelector, function (event) {
            if ($(event.target).closest('.button-container').length) return;
            event.preventDefault();
            event.stopPropagation();
            // Clicking an image inside a region edits just that image; the rest of the region opens the content editor.
            const image = $(event.target).closest('img');
            const placeholder = image.length ? $() : imagePlaceholder(event.target);
            if (image.length) openImageEditor(image);
            else if (placeholder.length) openImageEditor(placeholder);
            else openEditor($(this));
        });
        // Internal page navigation receives the same unpublished-change protection as the window.
        $(iframeDoc).on('click.neocms', 'a', function (event) {
            if (dirty && !window.confirm('Leave this page and discard unpublished changes?')) {
                event.preventDefault();
            }
        });
        // Welcome-guide shortcuts: the sandboxed page cannot run scripts, so its data-neo-open buttons are handled here,
        // and only on /cms/ pages and for whitelisted toolbar actions.
        if (currentUri().startsWith('/cms/')) {
            $(iframeDoc).on('click.neocms', '[data-neo-open]', function (event) {
                event.preventDefault();
                const target = $(this).attr('data-neo-open');
                if (WELCOME_SHORTCUTS.includes(target)) $('#' + target).trigger('click');
            });
            applyWelcomePermissions();
        }
        $(iframeDoc).on('click.neocms', '.duplicate-before, .duplicate-after', duplicateBlock);
        $(iframeDoc).on('click.neocms', '.delete-block', deleteBlock);
        // Editor-only cues (clickable images, editable-region hover outline, repeatable-block toolbar). The colours match
        // --neo-accent in editor.css. serialisePage() removes this <style>, so it never reaches drafts or published pages.
        $('<style id="neo-editor-style">').text(
            'img[data-neo-image],' + placeholderSelector + '[data-neo-image]{cursor:pointer;outline:2px dashed #2563eb;outline-offset:2px}'
            // Editable regions show a soft outline on hover so authors can see what they may change.
            + editableSelector + '{cursor:pointer;transition:outline-color .12s;outline:2px solid transparent;outline-offset:3px}'
            + editableSelector + ':hover{outline-color:rgba(37,99,235,.55)}'
            + editableSelector + ' img,' + editableSelector + ' ' + placeholderSelector + '{cursor:pointer}'
            + editableSelector + ' img:hover,' + editableSelector + ' ' + placeholderSelector + ':hover{outline:2px dashed #2563eb;outline-offset:2px}'
            // Clone and delete controls for repeatable blocks: a small floating toolbar.
            + '.neo-dupe>.button-container{position:absolute;top:6px;right:6px;z-index:50;display:flex;gap:2px;padding:3px;background:#fff;border:1px solid #e5e7eb;border-radius:8px;box-shadow:0 4px 12px rgba(16,24,40,.12);font:500 12px system-ui,sans-serif}'
            + '.neo-dupe>.button-container button{margin:0;padding:4px 8px;border:0;border-radius:6px;background:transparent;color:#374151;font:inherit;cursor:pointer}'
            + '.neo-dupe>.button-container button:hover{background:#eff6ff;color:#2563eb}'
            + '.neo-dupe>.button-container .delete-block:hover{background:#fef2f2;color:#b91c1c}'
        ).appendTo(iframeDoc.head || iframeDoc.documentElement);
        // Images marked by the site scan open the image dialogue, unless an editable region owns them.
        $(iframeDoc).on('click.neocms', 'img[data-neo-image], ' + placeholderSelector + '[data-neo-image]', function (event) {
            if ($(this).closest(editableSelector).length) return;
            event.preventDefault();
            event.stopPropagation();
            openImageEditor($(this));
        });
        addBlockControls();
        updateUrl();
        offerDraft();
    }

    /**
     * Reveal administrator-only parts of the welcome guide (marked data-neo-manage) by toggling a class on its <html>.
     * Called on frame load and again once the dashboard has delivered the real permissions.
     */
    function applyWelcomePermissions() {
        if (iframeDoc && currentUri().startsWith('/cms/')) {
            iframeDoc.documentElement.classList.toggle('neo-can-manage', !!permissions.manage);
        }
    }

    /** The photo-placeholder box containing a click target, when it has no real image yet. */
    function imagePlaceholder(target) {
        return $(target).closest(placeholderSelector).filter(function () { return !$(this).find('img').length; });
    }

    /** Open TinyMCE with the selected region's inner HTML. */
    function openEditor(element) {
        currentElement = element;
        $('#editor').val(element.html());
        $('#editModal').dialog('open');
    }

    /** Initialise TinyMCE after the dialogue is visible and measurable. */
    function initialiseEditor() {
        tinymce.init({
            // As tall as the window allows (up to 800px) while the whole dialogue (toolbars, buttons) stays in view.
            selector: '#editor', height: Math.max(200, Math.min(800, window.innerHeight - 260)), branding: false, promotion: false, license_key: 'gpl',
            plugins: 'preview searchreplace autolink autosave directionality code visualblocks visualchars fullscreen image link media codesample table charmap pagebreak nonbreaking anchor insertdatetime advlist lists wordcount quickbars emoticons help',
            toolbar: 'undo redo | blocks | bold italic underline | alignleft aligncenter alignright | bullist numlist | link image media neomedia table | code preview fullscreen',
            setup: function (editor) {
                editor.ui.registry.addButton('neomedia', {
                    text: 'Media library', icon: 'gallery', tooltip: 'Insert an uploaded image, document, video or audio file',
                    onAction: function () { openMedia(function (item) { editor.insertContent(mediaHtml(item)); }); }
                });
            },
            toolbar_mode: 'wrap',
            // jQuery UI centred the dialogue while it held only the small textarea; TinyMCE has since made it much
            // taller, so centre it again now its real height is known.
            init_instance_callback: function () {
                $('#editModal').dialog('option', 'position', {my: 'center', at: 'center', of: window});
            },
            // Display only: large photos fit the editing area; saved HTML keeps the page's own sizing.
            content_style: 'img{max-width:100%;height:auto}',
            images_upload_handler: uploadImage,
            automatic_uploads: true,
            // Resolve the region's relative images and links against the edited page (or its draft <base>), not /cms/.
            document_base_url: iframeDoc.baseURI,
            convert_urls: false
        });
    }

    /** Remove the editor instance when the dialogue closes. */
    function destroyEditor() {
        const editor = tinymce.get('editor');
        if (editor) editor.remove();
    }

    /**
     * Upload a TinyMCE image with progress reporting and CSRF protection.
     *
     * @return {Promise<string>} Resolves to the public image URL expected by TinyMCE.
     */
    function uploadImage(blobInfo, progress) {
        return new Promise(function (resolve, reject) {
            const form = new FormData();
            form.append('file', blobInfo.blob(), blobInfo.filename());
            form.append('csrf_token', csrfToken);
            $.ajax({
                url: basePath + '/cms/image_upload.php', method: 'POST', data: form, processData: false, contentType: false,
                xhr: function () {
                    const xhr = $.ajaxSettings.xhr();
                    xhr.upload.addEventListener('progress', function (event) {
                        if (event.lengthComputable) progress(event.loaded / event.total * 100);
                    });
                    return xhr;
                }
            }).done(function (response) { resolve(response.location); })
                .fail(function (xhr) { reject((xhr.responseJSON || {}).error || 'Upload failed'); });
        });
    }

    // Save applies the edit to the preview and keeps it as a private draft; the public page changes only on Publish.
    $('#saveBtn').on('click', function () {
        const changed = applyEditorContent();
        $('#editModal').dialog('close');
        if (changed) commitEdit();
    });

    // Publish Now and Schedule Publish act on the whole page, so the editor content is applied to the preview first.
    // The editor stays open until the action is confirmed, so a cancelled confirm or dialogue loses nothing.
    $('#publishBtn').on('click', async function () {
        if (!applyEditorContent()) return;
        markDirty();
        if (await publishPage()) $('#editModal').dialog('close');
    });
    $('#scheduleBtn').on('click', function () {
        if (!applyEditorContent()) return;
        markDirty();
        openSchedule();
    });

    /** Copy the content editor's HTML into the selected region of the preview; false when there is nothing to apply. */
    function applyEditorContent() {
        const editor = tinymce.get('editor');
        if (!(editor && currentElement)) return false;
        currentElement.html(editor.getContent());
        return true;
    }

    /** Clone a repeatable block before or after its source, then open the clone for editing. */
    function duplicateBlock(event) {
        event.preventDefault();
        event.stopPropagation();
        const source = $(this).closest('.neo-dupe');
        const clone = source.clone();
        clone.find('.button-container').remove();
        if ($(this).hasClass('duplicate-before')) clone.insertBefore(source); else clone.insertAfter(source);
        addBlockControls();
        markDirty();
        openEditor(clone);
    }

    /** Remove a repeatable block after explicit confirmation. */
    function deleteBlock(event) {
        event.preventDefault();
        event.stopPropagation();
        if (window.confirm('Delete this content block?')) {
            $(this).closest('.neo-dupe').remove();
            commitEdit();
        }
    }

    /** Add transient clone and delete controls to every repeatable block in the preview. */
    function addBlockControls() {
        $(iframeDoc).find('.neo-dupe').each(function () {
            const block = $(this);
            block.find('.button-container').remove();
            // Relative positioning anchors the absolutely positioned controls to this block.
            if (block.css('position') === 'static') {
                block.attr('data-neo-original-position', 'static').css('position', 'relative');
            }
            $('<div class="button-container"><button class="duplicate-before" title="Clone before">Before</button><button class="duplicate-after" title="Clone after">After</button><button class="delete-block" title="Delete block">Delete</button></div>').prependTo(block);
        });
    }

    /**
     * Clone and serialise the complete page after removing administration-only decorations.
     *
     * @return {string} A standalone HTML document suitable for drafts or publication.
     */
    function serialisePage() {
        if (!iframeDoc) throw new Error('No page is loaded');
        const clone = iframeDoc.cloneNode(true);
        $(clone).find('.button-container').remove();
        $(clone).find('[data-neo-original-position="static"]').css('position', '').removeAttr('data-neo-original-position');
        $(clone).find(editableSelector + ', .neo-dupe').css('cursor', '');
        $(clone).find('#neo-editor-style, base[data-neo-base]').remove();
        return '<!DOCTYPE html>\n' + clone.documentElement.outerHTML;
    }

    /** Return the public path of the page currently displayed in the iframe. */
    function currentUri() {
        const path = framePath;
        // Server-side URIs are relative to the site root, so drop the subfolder prefix.
        return basePath && (path === basePath || path.startsWith(basePath + '/')) ? path.slice(basePath.length) || '/' : path;
    }

    /** Save the in-memory page as a private server-side draft; the public page is untouched. */
    async function saveDraft(message) {
        try {
            await api('saveDraft', {uri: currentUri(), content: serialisePage()}, 'POST');
            dirty = false;
            draftSaved = true;
            // A draft now exists for this page, so leaving and returning must offer it again.
            loadedDrafts.delete(currentUri());
            updateUrl();
            showMessage(message || 'Saved as a draft.' + (permissions.publish ? ' Publish to make it live.' : ''), 'success');
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** An edit the author has confirmed (dialogue Save or Apply): mark the page changed and keep it as a draft. */
    async function commitEdit(message) {
        markDirty();
        await saveDraft(message);
    }

    /**
     * A note for publish messages when the web server lets browsers reuse pages (Cache-Control max-age), so visitors
     * may see the old version for a while. Checked once per session; empty when pages are not cached or the check fails.
     */
    function cacheNote() {
        // shortcut: reads only max-age on the home page, not Expires or per-folder rules; widen if hosts differ.
        cacheNote.result = cacheNote.result || fetch(basePath + '/', {method: 'HEAD', cache: 'no-store'}).then(function (response) {
            const header = response.headers.get('cache-control') || '';
            const age = /no-cache|no-store/i.test(header) ? 0 : parseInt((header.match(/max-age=(\d+)/i) || [])[1] || '0', 10);
            return age > 0 ? ' Your web server lets browsers keep pages for up to ' + Math.ceil(age / 60) + ' min, so visitors (and you) may need to refresh to see this.' : '';
        }).catch(function () { return ''; });
        return cacheNote.result;
    }

    /** Run the pre-publish accessibility prompt and publish the complete page. */
    async function publishPage() {
        if (!permissions.publish) return false;
        try {
            const issues = accessibilityIssues();
            if (issues.length && !window.confirm('The accessibility check found ' + issues.length + ' issue(s). Publish anyway?')) return false;
            const result = await api('save', {uri: currentUri(), content: serialisePage()}, 'POST');
            dirty = false;
            draftSaved = false;
            updateUrl();
            showMessage(result.message + await cacheNote(), 'success');
            addBlockControls();
            return true;
        } catch (error) {
            showMessage(error.message, 'error');
            return false;
        }
    }

    /** Offer to replace the public preview with its most recent saved draft. */
    /**
     * Give a draft the address of the page it belongs to. Writing HTML into the frame makes the frame's URL the admin
     * page's, so without a base the draft's relative stylesheets, images, and links would resolve inside /cms/ and the
     * page would render unstyled. The helper is marked so serialisePage() removes it again.
     */
    function withBase(html, pageUrl) {
        if (/<base[\s>]/i.test(html)) return html;
        const tag = '<base data-neo-base href="' + pageUrl.replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '">';
        return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, function (head) { return head + tag; }) : tag + html;
    }

    async function offerDraft() {
        const uri = currentUri();
        if (loadedDrafts.has(uri) || uri.startsWith('/cms/')) return;
        loadedDrafts.add(uri);
        try {
            const draft = await api('getDraft', {uri: uri});
            if (draft.exists && window.confirm('A saved draft exists for this page. Load it?')) {
                writingDraft = true;
                const pageUrl = iframeDoc.location.href;
                iframeDoc.open(); iframeDoc.write(withBase(draft.content, pageUrl)); iframeDoc.close();
                // The frame now matches the saved draft, so there is nothing unsaved.
                dirty = false;
                draftSaved = true;
                updateUrl();
            }
        } catch (error) {
            // A page without an available draft needs no noisy notification.
        }
    }

    /** Open the scheduling dialogue with a sensible default of one hour from now. */
    function openSchedule() {
        const date = new Date(Date.now() + 3600000);
        $('#publishAt').val(new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16));
        $('#scheduleDialog').dialog('open');
    }

    /** Convert the editor's local date to an absolute timestamp and queue the page. */
    async function schedulePage(event) {
        event.preventDefault();
        try {
            const result = await api('schedule', {uri: currentUri(), content: serialisePage(), publish_at: new Date($('#publishAt').val()).toISOString()}, 'POST');
            dirty = false;
            $('#scheduleDialog').dialog('close');
            if ($('#editModal').dialog('isOpen')) $('#editModal').dialog('close');
            showMessage(result.message, 'success');
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Load searchable page metadata and role-appropriate management controls. */
    async function openPages() {
        try {
            const pages = await api('getPages');
            const body = $('#fileList tbody').empty();
            $('#fileList .manage-col').toggle(permissions.manage);
            $('#pageSearch').val('');
            $('#pageListEmpty').prop('hidden', true);
            pages.forEach(function (page) {
                const row = $('<tr class="page-row">').attr('data-search', (page.name + ' ' + page.title).toLowerCase()).on('click', function () { page.pending ? openPendingPage(page.url) : navigateTo(page.url); });
                const name = $('<td class="page-cell">').append(docIcon());
                $('<button type="button" class="page-open">').text(page.name).appendTo(name);
                if (page.draft) $('<span class="badge-draft">').text(page.pending ? 'New - unpublished' : 'Draft').appendTo(name);
                // In the name cell, not the administrator-only actions column, so editors can discard their drafts too.
                if (page.draft && !page.pending && permissions.draft) {
                    $('<button type="button" class="danger-text">').text('Discard draft').on('click', function (event) { event.stopPropagation(); discardDraft(page.url); }).appendTo(name);
                }
                if (page.locked) $('<span class="badge-draft badge-locked">').text('Locked').appendTo(name);
                row.append(name, $('<td class="page-title">').text(page.title), $('<td class="page-date">').text(formatDate(page.modified)));
                const actions = $('<td class="row-actions manage-col">').toggle(permissions.manage).appendTo(row);
                if (permissions.manage && page.pending) {
                    $('<button type="button" class="danger-text">').text('Discard').on('click', function (event) { event.stopPropagation(); discardNewPage(page.url); }).appendTo(actions);
                } else if (permissions.manage) {
                    [['Create Template', 'template'], ['Duplicate', 'duplicate'], ['Rename', 'rename'], ['Delete', 'delete']].forEach(function (action) {
                        $('<button type="button">').text(action[0]).toggleClass('danger-text', action[1] === 'delete')
                            .on('click', function (event) { event.stopPropagation(); action[1] === 'template' ? setPageTemplate(page.url, true) : managePage(action[1], page.url); }).appendTo(actions);
                    });
                    $('<button type="button">').text(page.locked ? 'Unlock' : 'Lock')
                        .on('click', function (event) { event.stopPropagation(); lockPage(page.url, !page.locked); }).appendTo(actions);
                }
                body.append(row);
            });
            await loadNewPage();
            $('#fileListDialog').dialog('open');
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Small line icon; paths are SVG path markup drawn on a 24px grid. */
    function svgIcon(paths) {
        return $('<svg class="doc-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>');
    }

    /** Document icon shown beside each page. */
    function docIcon() {
        return svgIcon('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h6"/>');
    }

    /** Clock icon shown beside revision times. */
    function clockIcon() {
        return svgIcon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>');
    }

    /**
     * Append an empty table to a container and return its body.
     * Headings may be text or ready-made elements (for example a select-all checkbox).
     */
    function dataTable(container, headings) {
        const head = $('<tr>');
        headings.forEach(function (heading) { $('<th>').append(typeof heading === 'string' ? document.createTextNode(heading) : heading).appendTo(head); });
        const body = $('<tbody>');
        $('<div class="table-wrap">').append($('<table class="data-table">').append($('<thead>').append(head), body)).appendTo(container);
        return body;
    }

    /** A small button for a table row's action column; clicks do not also trigger the row. */
    function rowButton(label, handler, danger) {
        return $('<button type="button" class="row-button">').text(label).toggleClass('danger-text', !!danger)
            .on('click', function (event) { event.stopPropagation(); handler(); });
    }

    /** Short local date and time for the page table. */
    function formatDate(iso) {
        const date = new Date(iso);
        return isNaN(date) ? '' : date.toLocaleDateString(undefined, {day: 'numeric', month: 'short', year: 'numeric'}) + ', ' + date.toLocaleTimeString(undefined, {hour: '2-digit', minute: '2-digit'});
    }

    /** Hide page-picker rows that do not contain the case-insensitive search text. */
    function filterPages() {
        const query = $(this).val().toLowerCase();
        $('#fileList tbody tr').each(function () { $(this).toggle($(this).data('search').includes(query)); });
        $('#pageListEmpty').prop('hidden', $('#fileList tbody tr:visible').length > 0);
    }

    /** Navigate the preview after protecting any unpublished changes. */
    function navigateTo(url) {
        if (dirty && !window.confirm('Discard unpublished changes?')) return;
        dirty = false;
        $('#frameContainer').attr('src', basePath + url);
        $('#fileListDialog').dialog('close');
    }

    /** Run an administrator page operation, collecting a target path when required. */
    async function managePage(operation, uri) {
        let target = '';
        if (operation === 'delete') {
            if (!window.confirm('Delete ' + uri + '? A revision will be retained.')) return;
        } else {
            target = window.prompt('Target path', uri.replace(/\.html?$/, '') + (operation === 'duplicate' ? '-copy.html' : '.html'));
            if (!target) return;
        }
        try {
            const result = await api('page', {operation: operation, uri: uri, target: target}, 'POST');
            showMessage(result.message, 'success');
            openPages();
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Fill the New page section of the Pages dialogue with templates and navigation groups, at step 1. */
    async function loadNewPage() {
        $('#newPageSection').toggle(permissions.manage);
        if (!permissions.manage) return;
        try {
            const templates = await api('getTemplates');
            const menus = permissions.manage ? await api('menus') : {};
            // Both lists use the same table styling as the page picker; a row selects its radio button.
            const pick = function (body, name, value, checked, cells) {
                const row = $('<tr class="page-row">');
                const radio = $('<input type="radio">').attr('name', name).val(value).prop('checked', checked).on('click', function (event) { event.stopPropagation(); });
                row.on('click', function () { radio.prop('checked', true); });
                $('<td class="check-cell">').append(radio).appendTo(row);
                cells.forEach(function (cell) { row.append(cell); });
                body.append(row);
            };
            const list = $('#radioList').empty();
            const templateBody = dataTable(list, ['', 'Template', 'Source', 'Actions']);
            templates.forEach(function (item, index) {
                const name = $('<td class="page-cell">').append(docIcon(), $('<strong>').text(item.name));
                const actions = $('<td class="row-actions">');
                if (permissions.manage) actions.append(rowButton('Delete', function () { deleteTemplate(item); }, true));
                pick(templateBody, 'item', item.id, index === 0, [name, $('<td class="page-title">').text(item.detail ? 'Page ' + item.detail : 'Template file'), actions]);
            });
            const groups = $('#menuChoice').empty();
            const groupBody = dataTable(groups, ['', 'Navigation group', 'Items']);
            pick(groupBody, 'menu', '', true, [$('<td class="page-cell">').append($('<strong>').text('None')), $('<td class="page-title">').text('Do not add to navigation')]);
            Object.keys(menus).forEach(function (key) {
                pick(groupBody, 'menu', key, false, [$('<td class="page-cell">').append(docIcon(), $('<strong>').text(menus[key].title || key)), $('<td class="page-title">').text(menus[key].items.length + ' link(s)')]);
            });
            $('#pageName').val('');
            showNewPageStep(1);
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Show one step of the new-page wizard. */
    function showNewPageStep(step) {
        $('#newPageForm section').each(function () { $(this).prop('hidden', Number($(this).data('step')) !== step); });
        $('#newPageStep').text('Step ' + step + ' of 3');
        if (step > 1) $('#newPageForm section[data-step="' + step + '"]').find('input[type="text"]').first().trigger('focus');
    }

    /** Move between wizard steps, checking the current step is complete before going forward. */
    function stepNewPage(direction) {
        const step = Number($('#newPageForm section:not([hidden])').data('step'));
        if (direction > 0 && step === 1 && !$('input[name="item"]:checked').length) { showMessage('Choose a template.', 'error'); return; }
        if (direction > 0 && step === 2 && !$('#pageName').val().trim()) { showMessage('Enter a page name.', 'error'); return; }
        showNewPageStep(step + direction);
    }

    /** Create the page as a private draft (nothing is public yet) and open it for editing. */
    async function createPage(event) {
        event.preventDefault();
        try {
            const result = await api('newPage', {template: $('input[name="item"]:checked').val(), name: $('#pageName').val(), menu: $('input[name="menu"]:checked').val() || ''}, 'POST');
            await openPendingPage(result.url);
            showMessage(result.message, 'success');
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Open a page that has never been published: it exists only as a draft, so it is written into the preview. */
    async function openPendingPage(uri) {
        if (dirty && !window.confirm('Discard unpublished changes?')) return;
        try {
            const draft = await api('getDraft', {uri: uri});
            if (!draft.exists) throw new Error('This new page has no saved content.');
            dirty = false;
            framePath = basePath + uri;
            loadedDrafts.add(uri);
            writingDraft = true;
            $('#fileListDialog').dialog('close');
            $('#frameContainer').one('load.pending', function () {
                writingDraft = true;
                iframeDoc.open(); iframeDoc.write(withBase(draft.content, location.origin + basePath + uri)); iframeDoc.close();
                // Writing into a blank frame does not raise a second load event, so bind the editing handlers directly.
                writingDraft = true;
                initialiseFrame();
                draftSaved = true;
                updateUrl();
            });
            $('#frameContainer').attr('src', 'about:blank');
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Remove a template: a template file is deleted; a page used as a template is only unmarked (the page stays). */
    async function deleteTemplate(item) {
        const isPage = item.id.indexOf('page:') === 0;
        const message = isPage
            ? 'Stop using ' + item.detail + ' as a template? The page itself is not deleted.'
            : 'Delete the template file "' + item.name + '"? This cannot be undone. Pages already made from it are not affected.';
        if (!window.confirm(message)) return;
        try {
            showMessage((await api('deleteTemplate', {template: item.id}, 'POST')).message, 'success');
            loadNewPage();
        } catch (error) { showMessage(error.message, 'error'); }
    }

    async function setPageTemplate(uri, on) {
        try {
            showMessage((await api('setPageTemplate', {uri: uri, value: on ? '1' : '0'}, 'POST')).message, 'success');
            openPages();
        } catch (error) { showMessage(error.message, 'error'); }
    }

    async function lockPage(uri, on) {
        try {
            showMessage((await api('lockPage', {uri: uri, value: on ? '1' : '0'}, 'POST')).message, 'success');
            openPages();
        } catch (error) { showMessage(error.message, 'error'); }
    }

    async function discardNewPage(uri) {
        if (!window.confirm('Discard this unpublished page and its draft? This cannot be undone.')) return;
        try {
            showMessage((await api('discardNewPage', {uri: uri}, 'POST')).message, 'success');
            openPages();
        } catch (error) { showMessage(error.message, 'error'); }
    }

    async function discardDraft(uri) {
        if (!window.confirm('Discard the saved draft of ' + uri + '? The live page is not changed. This cannot be undone.')) return;
        try {
            showMessage((await api('discardDraft', {uri: uri}, 'POST')).message, 'success');
            if (uri === currentUri()) { draftSaved = false; updateUrl(); }
            openPages();
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Load the current page's revision history and render restore controls for publishers. */
    async function openRevisions() {
        try {
            const revisions = await api('revisions', {uri: currentUri()});
            const list = $('#revisionsList').empty();
            if (!revisions.length) {
                $('<p class="empty-state">').text('No revisions have been recorded for this page.').appendTo(list);
            } else {
                const body = dataTable(list, permissions.publish ? ['When', 'User', 'Reason', 'Actions'] : ['When', 'User', 'Reason']);
                revisions.forEach(function (revision) {
                    const row = $('<tr>');
                    $('<td class="page-cell">').append(clockIcon(), document.createTextNode(formatDate(revision.created))).appendTo(row);
                    row.append($('<td>').text(revision.user), $('<td class="page-title">').text(revision.reason));
                    if (permissions.publish) $('<td class="row-actions">').append(rowButton('Restore', function () { restoreRevision(revision.id); })).appendTo(row);
                    body.append(row);
                });
            }
            $('#toolsDialog').dialog('close');
            $('#revisionsDialog').dialog('open');
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Restore and publish a selected revision after confirmation. */
    async function restoreRevision(id) {
        if (!window.confirm('Restore and publish this revision?')) return;
        try {
            const result = await api('restoreRevision', {id: id}, 'POST');
            dirty = false;
            $('#frameContainer').attr('src', result.url + '?neo=' + Date.now());
            $('#revisionsDialog').dialog('close');
            showMessage(result.message, 'success');
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Media categories in display order; the server derives each file's category from its extension. */
    const MEDIA_CATEGORIES = [['imagery', 'Imagery'], ['documents', 'Documents'], ['video', 'Video'], ['audio', 'Audio']];
    let mediaItems = [];
    let mediaCategory = 'all';
    /** When set, the library is open to choose a file for the editor: called with the chosen item. */
    let mediaPick = null;

    /** Open the media library, optionally to pick a file for the open editor. */
    async function openMedia(pick) {
        mediaPick = typeof pick === 'function' ? pick : null;
        $('#mediaUploadReport').empty();
        await loadMedia();
        $('#mediaHint').text(mediaPick ? 'Choose a file to insert at the cursor.' : 'Upload files and organise them by type. Open a page and use the Media library button in the editor to insert them.');
        $('#mediaDialog').dialog('open');
    }

    /** Fetch the library and draw the category tabs and cards. */
    async function loadMedia() {
        try {
            mediaItems = await api('media');
            renderMedia();
        } catch (error) { showMessage(error.message, 'error'); }
    }

    function mediaIcon(category) {
        if (category === 'video') return svgIcon('<rect x="3" y="5" width="14" height="14" rx="2"/><path d="M17 10l4-2v8l-4-2z"/>');
        if (category === 'audio') return svgIcon('<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>');
        return docIcon();
    }

    /** HTML inserted into the editor for a library file, by category. */
    function mediaHtml(item) {
        const label = item.alt || item.original || item.name;
        if (item.category === 'imagery') return $('<img>').attr({src: item.url, alt: item.alt || ''})[0].outerHTML;
        if (item.category === 'video') return $('<video controls preload="metadata" style="max-width:100%">').attr('src', item.url)[0].outerHTML;
        if (item.category === 'audio') return $('<audio controls preload="none">').attr('src', item.url)[0].outerHTML;
        return $('<a>').attr('href', item.url).text(label + ' (' + item.ext.toUpperCase() + ', ' + formatBytes(item.size) + ')')[0].outerHTML;
    }

    function renderMedia() {
        const counts = {all: mediaItems.length};
        MEDIA_CATEGORIES.forEach(function (c) { counts[c[0]] = mediaItems.filter(function (item) { return item.category === c[0]; }).length; });
        const tabs = $('#mediaTabs').empty();
        [['all', 'All']].concat(MEDIA_CATEGORIES).forEach(function (c) {
            $('<button type="button" role="tab" class="media-tab">').text(c[1] + ' (' + counts[c[0]] + ')').attr('aria-selected', c[0] === mediaCategory ? 'true' : 'false')
                .on('click', function () { mediaCategory = c[0]; renderMedia(); }).appendTo(tabs);
        });
        const list = $('#mediaList').empty();
        const shown = mediaItems.filter(function (item) { return mediaCategory === 'all' || item.category === mediaCategory; });
        if (!shown.length) $('<p class="empty-state">').text(mediaItems.length ? 'Nothing in this category yet.' : 'No media yet. Use Upload files to add some.').appendTo(list);
        shown.forEach(function (item) {
            const card = $('<div class="media-card">');
            const thumb = item.category === 'imagery'
                ? $('<img>').attr({src: item.url, alt: item.alt || ''})
                : $('<div class="media-thumb">').append(mediaIcon(item.category), $('<span>').text(item.ext.toUpperCase()));
            thumb.on('click', function () { if (mediaPick) chooseMedia(item); }).appendTo(card);
            $('<strong>').text(item.original || item.name).attr('title', item.name).appendTo(card);
            $('<small>').text(item.ext.toUpperCase() + ' - ' + formatBytes(item.size) + ' - used ' + item.uses + ' time(s)').appendTo(card);
            const alt = $('<input type="text">').attr('placeholder', item.category === 'imagery' ? 'Alternative text' : 'Link text or description').val(item.alt).appendTo(card);
            const actions = $('<div class="media-actions">').appendTo(card);
            if (mediaPick) $('<button type="button">').text('Insert').addClass('media-insert').on('click', function () { item.alt = alt.val(); chooseMedia(item); }).appendTo(actions);
            else $('<button type="button">').text('Copy link').on('click', function () { copyText(location.origin + item.url); }).appendTo(actions);
            $('<button type="button">').text('Save description').on('click', async function () {
                try { showMessage((await api('updateMedia', {name: item.name, alt: alt.val()}, 'POST')).message, 'success'); item.alt = alt.val(); } catch (error) { showMessage(error.message, 'error'); }
            }).appendTo(actions);
            if (permissions.manage) $('<button type="button" class="danger-text">').text('Delete').on('click', function () { deleteMedia(item); }).appendTo(actions);
            list.append(card);
        });
    }

    function chooseMedia(item) {
        const pick = mediaPick;
        mediaPick = null;
        $('#mediaDialog').dialog('close');
        if (pick) pick(item);
    }

    function copyText(text) {
        (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(function () { showMessage('Link copied.', 'success'); }, function () { window.prompt('Copy this link:', text); });
    }

    /** Upload the chosen files one request each; every refusal is reported with its reason. */
    async function uploadMedia(files) {
        const report = $('#mediaUploadReport').empty();
        let done = 0;
        for (const file of files) {
            const form = new FormData();
            form.append('file', file, file.name);
            form.append('csrf_token', csrfToken);
            try {
                await $.ajax({url: basePath + '/cms/image_upload.php', method: 'POST', data: form, processData: false, contentType: false, dataType: 'json'});
                done++;
            } catch (xhr) {
                $('<div class="issue">').text(file.name + ': ' + ((xhr.responseJSON && xhr.responseJSON.error) || 'Upload failed')).appendTo(report);
            }
        }
        if (done) showMessage('Uploaded ' + done + ' of ' + files.length + ' file(s).', 'success');
        else showMessage('No files were uploaded.', 'error');
        await loadMedia();
    }

    /** Delete a media file, warning more firmly when public pages still reference it. */
    async function deleteMedia(item) {
        if (item.uses && !window.confirm('This file is used on ' + item.uses + ' page location(s). Delete it anyway?')) return;
        try { showMessage((await api('deleteMedia', {name: item.name}, 'POST')).message, 'success'); await loadMedia(); } catch (error) { showMessage(error.message, 'error'); }
    }

    // Pages per request: small enough for smooth progress updates, large enough to keep request overhead low.
    const SCAN_BATCH = 10;
    const APPLY_BATCH = 5;
    let siteScanBusy = false;

    /** Show the scan progress bar with a file count; without a total the bar is indeterminate. */
    function showScanProgress(label, done, total, current) {
        const bar = $('#scanProgressBar');
        if (total > 0) bar.attr('max', total).val(done); else bar.removeAttr('value');
        $('#scanProgressText').text(total > 0
            ? label + ': ' + done + ' of ' + total + ' pages (' + Math.round(done / total * 100) + '%)' + (current ? ' - ' + current : '')
            : label + '...');
        $('#siteScanProgress').prop('hidden', false);
    }

    /** Lock the scan controls while a batch run is in progress. */
    function setScanBusy(busy) {
        siteScanBusy = busy;
        $('#siteScanApply, #siteScanOptions input, #siteScanPages input').prop('disabled', busy);
    }

    /** Open the scan dialogue and analyse the site. */
    async function openSiteScan() {
        $('#toolsDialog').dialog('close');
        $('#siteScanDialog').dialog('open');
        await runSiteScan();
    }

    /** Analyse every page in small batches so progress and a page count can be shown. */
    async function runSiteScan() {
        if (siteScanBusy) return;
        setScanBusy(true);
        $('#siteScanSummary, #siteScanPages').empty();
        try {
            showScanProgress('Finding pages');
            const listing = await api('listSitePages');
            const results = [];
            const used = new Set();
            for (let i = 0; i < listing.pages.length; i += SCAN_BATCH) {
                const batch = listing.pages.slice(i, i + SCAN_BATCH);
                showScanProgress('Analysing', i, listing.pages.length, batch[0]);
                const result = await api('analyseSitePages', {uris: JSON.stringify(batch)});
                results.push.apply(results, result.pages);
                result.usedUploads.forEach(function (name) { used.add(name); });
            }
            if (listing.pages.length) showScanProgress('Analysed', listing.pages.length, listing.pages.length);
            else $('#scanProgressText').text('No pages found.');
            setScanBusy(false);
            renderSiteScan(buildSiteScan(results, listing.uploads, used));
        } catch (error) {
            showMessage(error.message, 'error');
            $('#siteScanProgress').prop('hidden', true);
        } finally {
            setScanBusy(false);
        }
    }

    /** Combine per-page results into the site totals, folder counts, and upload usage shown in the report. */
    function buildSiteScan(pages, uploads, usedUploads) {
        const summary = {pages: pages.length, editable: 0, needTagging: 0, manual: 0, images: 0, missingAlt: 0, brokenRefs: 0, seoGaps: 0};
        const structure = {};
        pages.forEach(function (page) {
            summary.editable += page.editableRegions > 0 ? 1 : 0;
            summary.needTagging += !page.editableRegions && page.proposed.length ? 1 : 0;
            summary.manual += !page.editableRegions && !page.proposed.length ? 1 : 0;
            summary.images += page.images;
            summary.missingAlt += page.missingAlt;
            summary.brokenRefs += page.broken.length;
            summary.seoGaps += page.seoMissing.some(function (key) { return key === 'title' || key === 'description'; }) ? 1 : 0;
            const folder = page.uri.replace(/[^/]*$/, '').replace(/(.)\/$/, '$1');
            structure[folder] = (structure[folder] || 0) + 1;
        });
        return {
            summary: summary, structure: structure, pages: pages,
            uploads: {files: uploads.length, unused: uploads.filter(function (name) { return !usedUploads.has(name); }).length}
        };
    }

    /** Render scan totals, folder structure, and one selectable row per page. */
    function renderSiteScan(scan) {
        const s = scan.summary;
        const summary = $('#siteScanSummary').empty();
        const stats = $('<div class="stat-row">').appendTo(summary);
        [
            [s.pages, 'pages found', ''], [s.editable, 'already editable', ''], [s.needTagging, 'can be made editable', ''],
            [s.manual, 'need manual tagging', 'No safe content area was found on these pages.'],
            [s.images + ' (' + s.missingAlt + ' without alt)', 'images', ''],
            [s.brokenRefs, 'broken references', 'Local image, CSS, or script files that do not exist.'],
            [s.seoGaps, 'missing title or description', ''], [scan.uploads.files + ' (' + scan.uploads.unused + ' unused)', 'uploaded files', '']
        ].forEach(function (stat) { $('<div class="stat">').attr('title', stat[2]).append($('<strong>').text(stat[0]), document.createTextNode(' ' + stat[1])).appendTo(stats); });
        const menus = {};
        scan.pages.forEach(function (page) {
            (page.navs || []).forEach(function (nav) {
                const menu = menus[nav.menu] = menus[nav.menu] || {pages: 0, links: nav.links, sigs: {}};
                menu.pages++;
                menu.sigs[nav.sig] = (menu.sigs[nav.sig] || 0) + 1;
            });
        });
        const menuText = Object.keys(menus).map(function (name) {
            const menu = menus[name], variants = Object.keys(menu.sigs).length;
            return name + ' (' + menu.links + ' links on ' + menu.pages + ' pages' + (variants > 1 ? ', ' + variants + ' different versions' : '') + ')';
        });
        if (menuText.length) $('<p class="scan-note">').text('Navigation: ' + menuText.join(', ')).appendTo(summary);
        $('<p class="scan-note">').text('Folders: ' + Object.keys(scan.structure).map(function (dir) { return dir + ' (' + scan.structure[dir] + ')'; }).join(', ')).appendTo(summary);

        // After the first run only pages with something new to do are listed; finished pages stay out of the way.
        const pending = scan.pages.filter(function (page) { return page.changes.length > 0; });
        const list = $('#siteScanPages').empty();
        if (!pending.length) {
            $('<p class="success-text">').text('Nothing new to change: all ' + scan.pages.length + ' page(s) are up to date.').appendTo(list);
        } else {
            $('<p>').text(pending.length + ' page(s) have changes to make (' + (scan.pages.length - pending.length) + ' already up to date):').appendTo(list);
            const all = $('<input type="checkbox" checked aria-label="Select all pages">');
            const body = dataTable(list, [all, 'Page', 'Changes to make']);
            all.on('change', function () { body.find('input:not(:disabled)').prop('checked', this.checked); });
            pending.forEach(function (page) {
                const row = $('<tr class="page-row">');
                const box = $('<input type="checkbox" checked>').val(page.uri).on('click', function (event) { event.stopPropagation(); });
                row.on('click', function () { if (!box.prop('disabled')) box.prop('checked', !box.prop('checked')); });
                $('<td class="check-cell">').append(box).appendTo(row);
                const name = $('<td class="page-cell">').append(docIcon(), $('<strong>').text(page.uri)).appendTo(row);
                if (page.title) $('<span class="page-sub">').text(page.title).appendTo(name);
                $('<td class="page-title">').text(page.changes.join('; ')).appendTo(row);
                body.append(row);
            });
        }
        $('#siteScanApply').prop('disabled', !pending.length);
    }

    /** Show the media scan progress bar with a page count; without a total the bar is indeterminate. */
    function showMediaScanProgress(label, done, total, current) {
        const bar = $('#mediaScanProgressBar');
        if (total > 0) bar.attr('max', total).val(done); else bar.removeAttr('value');
        $('#mediaScanProgressText').text(total > 0
            ? label + ': ' + done + ' of ' + total + ' pages (' + Math.round(done / total * 100) + '%)' + (current ? ' - ' + current : '')
            : label + '...');
        $('#mediaScanProgress').prop('hidden', false);
    }

    /** Open the media scan dialogue and scan the site. */
    async function openMediaScan() {
        $('#toolsDialog').dialog('close');
        $('#mediaScanDialog').dialog('open');
        await runMediaScan();
    }

    /** Analyse every page in small batches to find which managed uploads each one references. */
    async function runMediaScan() {
        $('#mediaScanSummary, #mediaScanResults').empty();
        try {
            showMediaScanProgress('Finding pages');
            const listing = await api('listMediaScan');
            const usedBy = {}; // filename -> [{uri, title}]
            for (let i = 0; i < listing.pages.length; i += SCAN_BATCH) {
                const batch = listing.pages.slice(i, i + SCAN_BATCH);
                showMediaScanProgress('Scanning', i, listing.pages.length, batch[0]);
                const result = await api('analyzeMediaUsage', {uris: JSON.stringify(batch)});
                result.pages.forEach(function (page) {
                    page.uploads.forEach(function (name) {
                        (usedBy[name] = usedBy[name] || []).push({uri: page.uri, title: page.title});
                    });
                });
            }
            if (listing.pages.length) showMediaScanProgress('Scanned', listing.pages.length, listing.pages.length);
            else $('#mediaScanProgressText').text('No pages found.');
            $('#mediaScanProgress').prop('hidden', true);
            renderMediaScan(listing.uploads, usedBy);
        } catch (error) {
            showMessage(error.message, 'error');
            $('#mediaScanProgress').prop('hidden', true);
        }
    }

    /** Group uploads by MEDIA_CATEGORIES and show, per file, whether and where it is used. */
    function renderMediaScan(uploads, usedBy) {
        const results = $('#mediaScanResults').empty();
        const unusedTotal = uploads.filter(function (u) { return !usedBy[u.name]; }).length;
        $('<p class="scan-note">').text(uploads.length + ' file(s), ' + unusedTotal + ' unused.').appendTo($('#mediaScanSummary').empty());
        MEDIA_CATEGORIES.forEach(function (c) {
            const items = uploads.filter(function (u) { return u.category === c[0]; });
            if (!items.length) return;
            $('<h3 class="dialog-section">').text(c[1] + ' (' + items.length + ')').appendTo(results);
            const body = dataTable(results, ['', 'File', 'Used on']);
            items.forEach(function (item) {
                const row = $('<tr>');
                const thumb = item.category === 'imagery'
                    ? $('<img class="scan-thumb">').attr({src: item.url, alt: ''})
                    : $('<div class="scan-thumb media-thumb">').append(mediaIcon(item.category), $('<span>').text(item.ext.toUpperCase()));
                $('<td>').append(thumb).appendTo(row);
                $('<td>').text(item.name).appendTo(row);
                const pages = usedBy[item.name];
                const cell = $('<td>').appendTo(row);
                if (pages) pages.forEach(function (p, idx) {
                    if (idx) cell.append(', ');
                    cell.append($('<button type="button" class="page-open">').text(p.title || p.uri).attr('title', p.uri)
                        .on('click', function () { $('#mediaScanDialog').dialog('close'); navigateTo(p.uri); }));
                });
                else $('<span class="scan-note">').text('Unused').appendTo(cell);
                body.append(row);
            });
        });
    }

    /** Add the chosen markers to the ticked pages in batches, showing progress, then refresh the report. */
    async function applySiteScan() {
        if (siteScanBusy) return;
        const uris = $('#siteScanPages tbody input:checked').map(function () { return $(this).val(); }).get();
        if (!uris.length) { showMessage('Select at least one page.', 'error'); return; }
        if (!window.confirm('Add editing markers to ' + uris.length + ' page(s)? A revision of each is kept.')) return;
        const options = {content: $('#scanContent').is(':checked'), images: $('#scanImages').is(':checked'), seo: $('#scanSeo').is(':checked'), menus: $('#scanMenus').is(':checked')};
        setScanBusy(true);
        let updated = 0;
        try {
            for (let i = 0; i < uris.length; i += APPLY_BATCH) {
                const batch = uris.slice(i, i + APPLY_BATCH);
                showScanProgress('Updating', i, uris.length, batch[0]);
                updated += (await api('applySiteTagging', {uris: JSON.stringify(batch), options: JSON.stringify(options)}, 'POST')).updated_pages;
            }
            showScanProgress('Updated', uris.length, uris.length);
            showMessage('Updated ' + updated + ' page(s). Each has a revision to restore.', 'success');
        } catch (error) {
            showMessage(error.message + ' (' + updated + ' page(s) were updated before this error.)', 'error');
        }
        setScanBusy(false);
        // Reload the preview so it picks up the new markers, unless that would discard unpublished edits.
        if (!dirty) document.getElementById('frameContainer').contentWindow.location.reload();
        await runSiteScan();
    }
    /** Open the image dialogue for an image outside any editable region, offering the media library. */
    async function openImageEditor(image) {
        currentImage = image;
        // A placeholder has no image yet, so it starts empty.
        $('#imageSrc').val(image.is('img') ? image.attr('src') || '' : '');
        $('#imageAlt').val(image.is('img') ? image.attr('alt') || '' : '');
        showImagePreview();
        $('#imageDialog').dialog('open');
    }

    /** Preview the dialogue's address as the page would load it (relative addresses resolve against the page, not /cms/). */
    function showImagePreview() {
        const src = $('#imageSrc').val().trim();
        let url = '';
        try { url = src ? new URL(src, iframeDoc.baseURI).href : ''; } catch (error) { /* an unparsable address shows no preview */ }
        $('#imagePreview').attr('src', url).prop('hidden', !url);
    }

    /** Swap the clicked image for one chosen (or uploaded) in the Media Library. */
    function replaceImage() {
        mediaCategory = 'imagery';
        openMedia(function (item) {
            if (item.category !== 'imagery') return showMessage('Choose an image file.', 'error');
            $('#imageSrc').val(item.url);
            // Keep the old description unless the library has one, so the author is not left with an empty alt.
            if (item.alt) $('#imageAlt').val(item.alt);
            showImagePreview();
        });
    }

    /** Apply the dialogue's image address and alternative text to the preview. */
    function applyImage(event) {
        event.preventDefault();
        if (!currentImage) return;
        if (currentImage.is('img')) {
            currentImage.attr({src: $('#imageSrc').val(), alt: $('#imageAlt').val()});
        } else {
            // Fill the placeholder's own shape (size, ratio, rounded corners) with the chosen image.
            const photo = $('<img data-neo-image>').attr({src: $('#imageSrc').val(), alt: $('#imageAlt').val()})
                .css({display: 'block', width: '100%', height: '100%', 'object-fit': 'cover', 'border-radius': 'inherit'});
            currentImage.removeAttr('role aria-label data-neo-image').empty().append(photo);
        }
        currentImage = null;
        $('#imageDialog').dialog('close');
        commitEdit();
    }

    /** Read current document metadata into the SEO form. */
    function openSeo() {
        if (!iframeDoc) return;
        $('#seoTitle').val(iframeDoc.title);
        $('#seoDescription').val(metaContent('description'));
        $('#seoImage').val(metaProperty('og:image'));
        $('#seoCanonical').val($(iframeDoc).find('link[rel="canonical"]').attr('href') || '');
        $('#seoNoIndex').prop('checked', /noindex/i.test(metaContent('robots')));
        $('#seoDialog').dialog('open');
    }

    /** Apply SEO form values to the in-memory iframe document. */
    function applySeo(event) {
        event.preventDefault();
        iframeDoc.title = $('#seoTitle').val();
        setMeta('name', 'description', $('#seoDescription').val());
        setMeta('property', 'og:title', $('#seoTitle').val());
        setMeta('property', 'og:description', $('#seoDescription').val());
        setMeta('property', 'og:image', $('#seoImage').val());
        setMeta('name', 'robots', $('#seoNoIndex').is(':checked') ? 'noindex,nofollow' : 'index,follow');
        let canonical = $(iframeDoc).find('link[rel="canonical"]');
        if (!canonical.length) canonical = $('<link rel="canonical">').appendTo(iframeDoc.head);
        canonical.attr('href', $('#seoCanonical').val());
        $('#seoDialog').dialog('close');
        commitEdit('SEO settings saved to the draft.' + (permissions.publish ? ' Publish to make them live.' : ''));
    }

    /** Return a named metadata value, or an empty string when the tag is absent. */
    function metaContent(name) {
        return $(iframeDoc).find('meta[name="' + name + '"]').attr('content') || '';
    }

    /** Return an Open Graph property value, or an empty string when absent. */
    function metaProperty(name) {
        return $(iframeDoc).find('meta[property="' + name + '"]').attr('content') || '';
    }

    /** Create or update one metadata tag in the preview document's head. */
    function setMeta(attribute, name, content) {
        let tag = $(iframeDoc).find('meta[' + attribute + '="' + name + '"]');
        if (!tag.length) tag = $('<meta>').attr(attribute, name).appendTo(iframeDoc.head);
        tag.attr('content', content);
    }

    /** Run the local accessibility checks and present every finding in a dialogue. */
    function runAccessibilityCheck() {
        const issues = accessibilityIssues();
        const results = $('#accessibilityResults').empty();
        if (!issues.length) results.append($('<p class="success-text">').text('No common content accessibility problems were found.'));
        else issues.forEach(function (issue) { $('<div class="issue">').text(issue).appendTo(results); });
        $('#toolsDialog').dialog('close');
        $('#accessibilityDialog').dialog('open');
    }

    /**
     * Inspect common authoring concerns that can be checked safely in the browser.
     * This is a practical pre-flight check, not a claim of full WCAG conformance.
     */
    function accessibilityIssues() {
        if (!iframeDoc) return ['No page is loaded.'];
        const issues = [];
        $(iframeDoc).find('img').each(function (index) { if (!this.hasAttribute('alt')) issues.push('Image ' + (index + 1) + ' has no alt attribute.'); });
        $(iframeDoc).find('a').each(function (index) { if (!$(this).text().trim() && !$(this).attr('aria-label')) issues.push('Link ' + (index + 1) + ' has no accessible text.'); });
        let previous = 0;
        $(iframeDoc).find('h1,h2,h3,h4,h5,h6').each(function () {
            const level = Number(this.tagName.slice(1));
            if (previous && level > previous + 1) issues.push('Heading level jumps from H' + previous + ' to H' + level + '.');
            previous = level;
        });
        if ($(iframeDoc).find('h1').length !== 1) issues.push('The page should normally contain exactly one H1 heading.');
        if (!iframeDoc.title.trim()) issues.push('The page title is empty.');
        if (!metaContent('description')) issues.push('The meta description is empty.');
        $(iframeDoc).find('input,select,textarea').each(function () { if (!this.id || !$(iframeDoc).find('label[for="' + this.id + '"]').length) issues.push('A form field has no associated label.'); });
        return issues;
    }

    /** Load the shared-content registry and allow an existing block to be selected for editing. */
    async function openShared() {
        try {
            const blocks = await api('shared');
            const keys = Object.keys(blocks);
            const list = $('#sharedList').empty();
            if (!keys.length) {
                $('<p class="empty-state">').text('No shared blocks yet. Use the form below to create one.').appendTo(list);
            } else {
                const body = dataTable(list, ['Block', 'Last updated', 'Updated by', 'Actions']);
                keys.forEach(function (key) {
                    const load = function () { $('#sharedKey').val(key); $('#sharedContent').val(blocks[key].content); };
                    const row = $('<tr class="page-row">').on('click', load);
                    $('<td class="page-cell">').append(docIcon(), $('<strong>').text(key)).appendTo(row);
                    row.append($('<td class="page-date">').text(formatDate(blocks[key].updated)), $('<td>').text(blocks[key].user || ''),
                        $('<td class="row-actions">').append(rowButton('Edit', load)));
                    body.append(row);
                });
            }
            $('#toolsDialog').dialog('close');
            $('#sharedDialog').dialog('open');
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Save and propagate a shared block, optionally marking the selected region with its key. */
    async function saveShared(event) {
        event.preventDefault();
        try {
            const key = $('#sharedKey').val();
            const result = await api('saveShared', {key: key, content: $('#sharedContent').val()}, 'POST');
            if (currentElement && window.confirm('Mark the currently selected editable region as this shared block?')) {
                currentElement.attr('data-neo-shared', key).html($('#sharedContent').val());
                await commitEdit(result.message + ' This page was also saved as a draft.');
            } else {
                showMessage(result.message, 'success');
            }
            openShared();
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Own account, role descriptions, and (administrators) account management. Secrets never come back from the server. */
    async function openUsers() {
        try {
            $('#userForm, #confirmBox, #inviteResult').prop('hidden', true);
            $('#profileCurrent, #pwCurrent, #pwNew, #pwConfirm').val('');
            await loadUsers();
            $('#toolsDialog').dialog('close');
            $('#usersDialog').dialog('open');
        } catch (error) { showMessage(error.message, 'error'); }
    }

    async function loadUsers() {
        const data = await api('users');
        usersData = data;
        $('#profileLogin').val(data.me.username);
        $('#profileName').val(data.me.name || data.me.username);
        $('#profileEmail').val(data.me.email);
        $('#passwordForm').prop('hidden', data.me.managed);
        $('#passwordManaged').prop('hidden', !data.me.managed);
        const roles = dataTable($('#rolesList').empty(), ['Role', 'What it can do']);
        Object.keys(data.roles).forEach(function (role) {
            const name = $('<td class="page-cell">').append(docIcon(), $('<strong>').text(role.charAt(0).toUpperCase() + role.slice(1)));
            if (role === data.me.role) name.append($('<span class="badge-pending">').text('You'));
            roles.append($('<tr>').append(name, $('<td class="page-title">').text(data.roles[role])));
        });
        $('#userAdmin').toggle(permissions.manage);
        const list = $('#userList').empty();
        if (!permissions.manage) return;
        const body = dataTable(list, ['Name and login name', 'Email', 'Role', 'Status', 'Actions']);
        data.users.forEach(function (account) {
            const isMe = account.username === data.me.username;
            const name = $('<td class="page-cell">').append(docIcon(), $('<strong>').text(account.name || account.username), $('<span class="page-sub">').text(account.username));
            const status = $('<td>');
            if (account.managed) $('<span class="badge-draft">').attr('title', 'Managed in config.local.php').text('Config').appendTo(status);
            else if (account.status === 'blocked') $('<span class="badge-failed">').text('Blocked').appendTo(status);
            else if (account.status === 'invited') $('<span class="badge-draft">').text(account.inviteExpired ? 'Invite expired' : 'Invited').appendTo(status);
            else $('<span class="badge-pending">').text('Active').appendTo(status);
            const actions = $('<td class="row-actions">');
            if (!account.managed && !isMe) {
                if (account.status === 'invited') actions.append(rowButton('Re-invite', function () { showUserForm('reinvite', account); }));
                else actions.append(rowButton('Edit', function () { showUserForm('edit', account); }));
                if (account.status !== 'invited') actions.append(rowButton(account.status === 'blocked' ? 'Unblock' : 'Block', function () { blockUser(account); }));
                actions.append(rowButton('Delete', function () { deleteUser(account); }, true));
            }
            body.append($('<tr>').append(name, $('<td class="page-date">').text(account.email), $('<td>').text(account.role.charAt(0).toUpperCase() + account.role.slice(1)), status, actions));
        });
    }

    /** Show the add/edit/invite form; the username and password fields appear only where they apply. */
    function showUserForm(mode, account) {
        const isNew = mode === 'add' || mode === 'invite';
        const invite = mode === 'invite' || mode === 'reinvite';
        $('#inviteResult, #confirmBox').prop('hidden', true);
        $('#userForm').data('mode', mode).prop('hidden', false);
        $('#userFormTitle').text({add: 'Add user', edit: 'Edit user', invite: 'Invite user', reinvite: 'Re-invite user'}[mode]);
        $('#userExisting').val(isNew ? '' : account.username);
        $('#userUsername').val('').prop('required', mode === 'add');
        $('#userUsernameRow').prop('hidden', mode !== 'add');
        $('#userName').val(isNew ? '' : account.name);
        $('#userEmail').val(isNew ? '' : account.email).prop('required', invite);
        $('#userRole').val(isNew ? 'editor' : account.role);
        $('#userPassword').val('').prop('required', mode === 'add');
        $('#userPasswordRow').prop('hidden', invite);
        $('#userPasswordNote').text(mode === 'edit' ? '(leave blank to keep the current password; 12 to 72 characters)' : '(12 to 72 characters)');
        $('#userConfirm').val('');
        $('#userSubmit').text(invite ? 'Create invitation' : 'Save user');
        $('#userName').trigger('focus');
    }

    async function saveUserForm(event) {
        event.preventDefault();
        const mode = $('#userForm').data('mode');
        const invite = mode === 'invite' || mode === 'reinvite';
        const data = {existing: $('#userExisting').val(), name: $('#userName').val(), email: $('#userEmail').val(), role: $('#userRole').val(), confirm_password: $('#userConfirm').val()};
        if (!invite) { data.password = $('#userPassword').val(); if (mode === 'add') data.username = $('#userUsername').val(); }
        try {
            const result = await api(invite ? 'inviteUser' : 'saveUser', data, 'POST');
            $('#userForm').prop('hidden', true);
            $('#userPassword, #userConfirm').val('');
            if (invite) {
                $('#inviteLink').val(location.origin + result.link);
                $('#inviteLogin').text(result.username);
                $('#inviteResult').prop('hidden', false);
            }
            showMessage(result.message, 'success');
            await loadUsers();
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Ask for the administrator's own password inline; resolves to the password, or null when cancelled. */
    function askPassword(title) {
        return new Promise(function (resolve) {
            $('#userForm, #inviteResult').prop('hidden', true);
            $('#confirmTitle').text(title);
            $('#confirmPassword').val('');
            $('#confirmBox').prop('hidden', false).off('submit.ask').on('submit.ask', function (event) {
                event.preventDefault();
                const value = $('#confirmPassword').val();
                $('#confirmPassword').val('');
                $('#confirmBox').prop('hidden', true);
                resolve(value);
            });
            $('#confirmCancel').off('click.ask').on('click.ask', function () { $('#confirmPassword').val(''); $('#confirmBox').prop('hidden', true); resolve(null); });
            $('#confirmPassword').trigger('focus');
        });
    }

    async function blockUser(account) {
        const blocking = account.status !== 'blocked';
        const password = await askPassword((blocking ? 'Block ' : 'Unblock ') + account.username + '? Confirm with your password');
        if (password === null) return;
        try {
            showMessage((await api('blockUser', {username: account.username, blocked: blocking ? '1' : '0', confirm_password: password}, 'POST')).message, 'success');
            await loadUsers();
        } catch (error) { showMessage(error.message, 'error'); }
    }

    async function deleteUser(account) {
        if (!window.confirm('Delete ' + account.username + '? This cannot be undone.')) return;
        const password = await askPassword('Delete ' + account.username + '? Confirm with your password');
        if (password === null) return;
        try {
            showMessage((await api('deleteUser', {username: account.username, confirm_password: password}, 'POST')).message, 'success');
            await loadUsers();
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Wire the Users dialogue forms once. */
    function bindUsers() {
        $('#profileForm').on('submit', async function (event) {
            event.preventDefault();
            try {
                const result = await api('saveProfile', {name: $('#profileName').val(), email: $('#profileEmail').val(), current_password: $('#profileCurrent').val()}, 'POST');
                $('#profileCurrent').val('');
                $('#whoami').text(result.name);
                showMessage(result.message, 'success');
                await loadUsers();
            } catch (error) { showMessage(error.message, 'error'); }
        });
        $('#passwordForm').on('submit', async function (event) {
            event.preventDefault();
            try {
                const result = await api('changePassword', {current_password: $('#pwCurrent').val(), new_password: $('#pwNew').val(), confirm_password: $('#pwConfirm').val()}, 'POST');
                $('#pwCurrent, #pwNew, #pwConfirm').val('');
                showMessage(result.message, 'success');
            } catch (error) { showMessage(error.message, 'error'); }
        });
        $('#userAddButton').on('click', function () { showUserForm('add'); });
        $('#userInviteButton').on('click', function () { showUserForm('invite'); });
        $('#userCancel').on('click', function () { $('#userForm').prop('hidden', true); $('#userPassword, #userConfirm').val(''); });
        $('#userForm').on('submit', saveUserForm);
        $('#inviteCopy').on('click', function () {
            const field = $('#inviteLink')[0];
            field.select();
            (navigator.clipboard ? navigator.clipboard.writeText(field.value) : Promise.reject()).then(function () { showMessage('Invitation link copied.', 'success'); }, function () { document.execCommand('copy'); showMessage('Invitation link selected; press Ctrl+C to copy.', 'success'); });
        });
    }

    /** Load named navigation menus and their editable line-based representation. */
    async function openMenus() {
        try {
            const menus = await api('menus');
            const names = Object.keys(menus);
            const list = $('#menuList').empty();
            $('#menuForm').prop('hidden', true);
            if (!names.length) {
                $('<p class="empty-state">').text('No menus yet. Use "Scan site for new navigation" to find them.').appendTo(list);
            } else {
                const body = dataTable(list, ['Menu', 'Items', 'Last updated', 'Actions']);
                names.forEach(function (name) {
                    const load = function () {
                        $('#menuName').val(name);
                        $('#menuKey').text(name);
                        $('#menuTitle').val(menus[name].title || '');
                        $('#menuForm').prop('hidden', false);
                        $('#menuItems').val(menus[name].items.map(function (item) { return item.label + ' | ' + item.url + (item.parent ? ' | ' + item.parent : ''); }).join('\n'));
                    };
                    const row = $('<tr class="page-row">').on('click', load);
                    const cell = $('<td class="page-cell">').append(docIcon(), $('<strong>').text(menus[name].title || name)).appendTo(row);
                    if (menus[name].title) $('<span class="page-sub">').text(name).appendTo(cell);
                    row.append($('<td>').text(menus[name].items.length), $('<td class="page-date">').text(formatDate(menus[name].updated)),
                        $('<td class="row-actions">').append(rowButton('Edit', load), rowButton('Delete', function () { deleteMenu(name); }, true)));
                    body.append(row);
                });
            }
            $('#toolsDialog').dialog('close');
            $('#menusDialog').dialog('open');
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Parse menu lines, save the structure, and optionally insert its rendered navigation. */
    /** Find navigation blocks no menu is attached to yet (for example, one a developer added to a page) and offer to expose them. */
    async function scanForNavigation() {
        const button = $('#menuScanButton').prop('disabled', true).text('Scanning...');
        try {
            const listing = await api('listSitePages');
            const found = {};
            for (let i = 0; i < listing.pages.length; i += SCAN_BATCH) {
                const batch = listing.pages.slice(i, i + SCAN_BATCH);
                button.text('Scanning ' + Math.min(i + SCAN_BATCH, listing.pages.length) + ' of ' + listing.pages.length + '...');
                (await api('analyseSitePages', {uris: JSON.stringify(batch), allNavs: 1})).pages.forEach(function (page) {
                    page.navs.filter(function (nav) { return !nav.tagged; }).forEach(function (nav) {
                        const entry = found[nav.menu] = found[nav.menu] || {links: nav.links, pages: []};
                        entry.pages.push(page.uri);
                    });
                });
            }
            const names = Object.keys(found);
            if (!names.length) { showMessage('No new navigation found. Every navigation block is already a menu.', 'success'); return; }
            const known = await api('menus');
            const summary = names.map(function (name) {
                return '- ' + name + ': ' + found[name].links + ' links on ' + found[name].pages.length + ' page(s)' + (known[name] ? ' (joins the existing menu)' : ' (new menu)');
            }).join('\n');
            if (!window.confirm('New navigation found:\n' + summary + '\n\nAdd these to Navigation Menus? Each changed page keeps a revision.')) return;
            const pages = Array.from(new Set([].concat.apply([], names.map(function (name) { return found[name].pages; }))));
            for (let i = 0; i < pages.length; i += APPLY_BATCH) {
                await api('applySiteTagging', {uris: JSON.stringify(pages.slice(i, i + APPLY_BATCH)), options: JSON.stringify({menus: true, allNavs: true})}, 'POST');
            }
            showMessage('Added ' + names.length + ' menu(s) from ' + pages.length + ' page(s).', 'success');
            if (!dirty) document.getElementById('frameContainer').contentWindow.location.reload();
            openMenus();
        } catch (error) { showMessage(error.message, 'error'); }
        finally { button.prop('disabled', false).text('Scan site for new navigation'); }
    }

    async function deleteMenu(name) {
        if (!window.confirm("Delete the menu '" + name + "'? Pages keep the navigation they already have, but it will no longer update from this menu.")) return;
        try {
            showMessage((await api('deleteMenu', {name: name}, 'POST')).message, 'success');
            openMenus();
        } catch (error) { showMessage(error.message, 'error'); }
    }

    async function saveMenu(event) {
        event.preventDefault();
        const items = $('#menuItems').val().split('\n').map(function (line) {
            const parts = line.split('|');
            return {label: (parts[0] || '').trim(), url: (parts[1] || '').trim(), parent: (parts[2] || '').trim()};
        }).filter(function (item) { return item.url; });
        try {
            const result = await api('saveMenu', {name: $('#menuName').val(), title: $('#menuTitle').val(), items: JSON.stringify(items)}, 'POST');
            if (currentElement && window.confirm('Insert this menu into the currently selected editable region?')) {
                currentElement.html(result.html);
                await commitEdit(result.message + ' This page was also saved as a draft.');
            } else {
                showMessage(result.message + (result.updated_pages ? await cacheNote() : ''), 'success');
                // The server rewrote the pages, so show the new menu in the preview (as the navigation scan does).
                if (!dirty && result.updated_pages) document.getElementById('frameContainer').contentWindow.location.reload();
                else if (dirty && result.updated_pages) showMessage(result.message + ' Publish or discard your unsaved edits to see the new menu here.', 'success');
            }
            openMenus();
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /**
     * Refresh authoritative permissions and dashboard data, optionally opening the dialogue.
     * Server permissions control visibility; the server still enforces every operation regardless.
     */
    async function loadDashboard(open) {
        try {
            const dashboard = await api('dashboard');
            permissions = dashboard.permissions;
            $('.publish-only').toggle(permissions.publish);
            $('.manage-only').toggle(permissions.manage);
            applyWelcomePermissions();
            const content = $('#dashboardContent').empty();
            const draftUris = Object.keys(dashboard.drafts);
            const jobIds = Object.keys(dashboard.schedules);

            $('<div class="stat-row">').append(
                $('<div class="stat">').append($('<strong>').text(draftUris.length), document.createTextNode(' draft(s)')),
                $('<div class="stat">').append($('<strong>').text(jobIds.length), document.createTextNode(' scheduled publication(s)'))
            ).appendTo(content);

            if (jobIds.length) {
                $('<h3 class="dialog-section">').text('Scheduled publications').appendTo(content);
                const body = dataTable(content, permissions.schedule ? ['Page', 'Publishes', 'Status', 'Actions'] : ['Page', 'Publishes', 'Status']);
                jobIds.forEach(function (id) {
                    const job = dashboard.schedules[id];
                    const row = $('<tr>');
                    $('<td class="page-cell">').append(docIcon(), document.createTextNode(job.uri)).appendTo(row);
                    row.append($('<td class="page-date">').text(formatDate(job.publish_at)),
                        $('<td>').append($('<span>').addClass(job.status === 'failed' ? 'badge-failed' : 'badge-pending').text(job.status === 'failed' ? 'Failed' : 'Pending')));
                    if (permissions.schedule) $('<td class="row-actions">').append(rowButton('Cancel', function () { cancelSchedule(id); })).appendTo(row);
                    body.append(row);
                });
            }
            if (draftUris.length) {
                $('<h3 class="dialog-section">').text('Drafts').appendTo(content);
                const body = dataTable(content, ['Page', 'Saved', 'By']);
                draftUris.forEach(function (uri) {
                    const row = $('<tr>');
                    $('<td class="page-cell">').append(docIcon(), document.createTextNode(uri)).appendTo(row);
                    row.append($('<td class="page-date">').text(formatDate(dashboard.drafts[uri].updated)), $('<td>').text(dashboard.drafts[uri].user || ''));
                    body.append(row);
                });
            }

            if ((dashboard.deleted || []).length) {
                $('<h3 class="dialog-section">').text('Deleted pages').appendTo(content);
                const body = dataTable(content, ['Page', 'Deleted', 'By', 'Actions']);
                dashboard.deleted.forEach(function (item) {
                    body.append($('<tr>').append($('<td class="page-cell">').append(docIcon(), document.createTextNode(item.uri)), $('<td class="page-date">').text(formatDate(item.created)),
                        $('<td>').text(item.user || ''), $('<td class="row-actions">').append(rowButton('Recover', function () { recoverPage(item); }))));
                });
            }

            $('<h3 class="dialog-section">').text('Recent activity').appendTo(content);
            if (!dashboard.activity.length) {
                $('<p class="empty-state">').text('No activity has been recorded yet.').appendTo(content);
            } else {
                const body = dataTable(content, ['When', 'User', 'Action', 'Target']);
                dashboard.activity.forEach(function (entry) {
                    body.append($('<tr>').append($('<td class="page-date">').text(formatDate(entry.created)), $('<td>').text(entry.user),
                        $('<td>').text(entry.action), $('<td class="page-title">').text(entry.target)));
                });
            }
            if ((dashboard.notices || []).length) {
                $('<h3 class="dialog-section important-note">').text('Recommendations').appendTo(content);
                dashboard.notices.forEach(function (notice) { $('<p class="scan-note important-note">').text(notice).appendTo(content); });
            }
            if (dashboard.problems.length) {
                $('<h3 class="dialog-section">').text('System problems').appendTo(content);
                dashboard.problems.forEach(function (problem) { $('<div class="issue">').text(problem).appendTo(content); });
            }
            if (open) $('#dashboardDialog').dialog('open');
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Recreate a deleted page from its snapshot, then open it. */
    async function recoverPage(item) {
        if (!window.confirm('Recover ' + item.uri + '? It will be published again as it was when deleted.')) return;
        try {
            const result = await api('restoreRevision', {id: item.id}, 'POST');
            $('#dashboardDialog').dialog('close');
            navigateTo(result.url);
            showMessage('Page recovered: ' + result.url, 'success');
        } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Cancel one queued publication and refresh the dashboard. */
    async function cancelSchedule(id) {
        try { showMessage((await api('cancelSchedule', {id: id}, 'POST')).message, 'success'); loadDashboard(true); } catch (error) { showMessage(error.message, 'error'); }
    }

    /** End the session after protecting unpublished browser changes. */
    async function logout() {
        if (dirty && !window.confirm('Log out and discard unpublished changes?')) return;
        try { await api('logout', {}, 'POST'); window.location.href = basePath + '/cms/login/'; } catch (error) { showMessage(error.message, 'error'); }
    }

    /** Mark the preview as unpublished and refresh its toolbar status. */
    function markDirty() {
        dirty = true;
        updateUrl();
    }

    /**
     * Refresh the top bar for the page in the preview: its path (when showFullUrl is on), a status pill
     * (Live, Draft saved, Unsaved changes), and which of Save draft, Schedule, and Publish are available.
     */
    function updateUrl() {
        const box = $('#urlbox').empty();
        // The welcome guide and other /cms/ pages are not site pages, so there is nothing to save or publish.
        const onPage = !!iframeDoc && !currentUri().startsWith('/cms/');
        $('#topSave').prop('disabled', !(onPage && dirty));
        $('#topPublish, #topSchedule').prop('disabled', !(onPage && (dirty || draftSaved)));
        if (!onPage) {
            box.append($('<span class="page-hint">').text('Open Pages to choose a page to edit'));
            return;
        }
        if (box.data('show-path')) box.append($('<span class="page-path">').attr('title', framePath).text(framePath));
        box.append($('<span class="status-pill">')
            .addClass(dirty ? 'is-unsaved' : draftSaved ? 'is-draft' : '')
            .text(dirty ? 'Unsaved changes' : draftSaved ? 'Draft saved' : 'Live'));
    }

    /** Format a byte count compactly for media cards. */
    function formatBytes(bytes) {
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / 1048576).toFixed(1) + ' MB';
    }
})(jQuery);

/** Display a temporary, colour-coded status message above the administration interface. */
/** Show a success or error snackbar; errors stay longer and are announced to assistive technology immediately. */
function showMessage(message, type) {
    const bar = jQuery('#message-bar');
    const isError = type === 'error';
    bar.attr('role', isError ? 'alert' : 'status').removeClass('show is-success is-error').addClass(isError ? 'is-error' : 'is-success').prop('hidden', false);
    bar.find('.snack-text').text(message || 'Done');
    void bar[0].offsetWidth; // Restart the transition when a message replaces another.
    bar.addClass('show');
    window.clearTimeout(showMessage.timer);
    showMessage.timer = window.setTimeout(hideMessage, isError ? 9000 : 5000);
}

/** Slide the snackbar away, then remove it from the layout. */
function hideMessage() {
    const bar = jQuery('#message-bar').removeClass('show');
    window.setTimeout(function () { if (!bar.hasClass('show')) bar.prop('hidden', true); }, 250);
}

jQuery(function () { jQuery('#message-bar .snack-close').on('click', hideMessage); });