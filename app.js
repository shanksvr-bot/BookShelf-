const SUPABASE_URL='https://msyzkbeqmifdxoztsymd.supabase.co';
const SUPABASE_ANON_KEY='sb_publishable_7_5SW6vnp7CfY4FBahMtvA_Ku44atcG';
const supabaseClient=supabase.createClient(SUPABASE_URL,SUPABASE_ANON_KEY);

// LIVE SYNC BETWEEN DEVICES
let booksChannel = null;
let realtimeRefreshTimer = null;

async function startRealtimeSync(user) {
  if (booksChannel) {
    await supabaseClient.removeChannel(booksChannel);
    booksChannel = null;
  }

  booksChannel = supabaseClient
    .channel('books-live-sync')
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'books',
        filter: `user_id=eq.${user.id}`
      },
      () => {
        clearTimeout(realtimeRefreshTimer);

        realtimeRefreshTimer = setTimeout(async () => {
          const { data, error } = await supabaseClient
            .from('books')
            .select('*')
            .eq('user_id', user.id);

          if (error) {
            console.error('Live sync error:', error);
            return;
          }

          books = data.map(book => ({
            id: book.local_id || book.id,
            cloudId: book.id,
            ownerId: book.user_id,
            isSharedCopy: false,
            isbn: book.isbn,
            title: book.title,
            author: book.author,
            cover: book.cover,
            spineImage: book.spine_image || '',
            publisher: book.publisher,
            year: book.year,
            description: book.description,
            status: book.status,
            added: book.added,
            store: book.store,
            price: book.price,
            notes: book.notes,
            familyId: book.family_id || null,
            personalVisible: book.personal_visible !== false
          }));

          localStorage.setItem(KEY, JSON.stringify(books));
          renderAll();

          console.log('Live library sync complete');
        }, 300);
      }
    )
    .subscribe((status) => {
      console.log('Live sync status:', status);
    });
}

let KEY='bookshelf_books_v1';
let books=[];
let currentFilter='all';
let scannerControls=null,zxingReader=null,scanLocked=false,candidateISBN='',candidateHits=0,candidateSince=0,scanVideo=null;
let shelfCandidates=[], shelfWorker=null;
let shelfSourceImage='';
let scanDestination='owned';
let shelfFamilyMode=false;

const $=s=>document.querySelector(s),$$=s=>document.querySelectorAll(s);
let cloudSaveTimer;

// Shelf Scan upload notification state
let shelfAddInProgress = false;
let shelfToastTimer = null;


/* =========================================================
   APP NOTIFICATIONS
========================================================= */

function showAppNotification(message, type='info', duration=0){

  let toast = document.getElementById('appNotification');

  if(!toast){

    toast = document.createElement('div');
    toast.id = 'appNotification';

    toast.style.cssText = `
      position:fixed;
      left:50%;
      bottom:90px;
      transform:translateX(-50%);
      z-index:99999;
      width:max-content;
      max-width:90%;
      padding:14px 20px;
      border-radius:12px;
      background:#17212b;
      color:white;
      font-size:14px;
      font-weight:600;
      text-align:center;
      box-shadow:0 4px 18px rgba(0,0,0,.25);
      opacity:0;
      transition:opacity .2s ease;
      pointer-events:none;
    `;

    document.body.appendChild(toast);
  }

  clearTimeout(shelfToastTimer);

  toast.style.background =
    type === 'error' ? '#a83232' :
    type === 'success' ? '#237747' :
    '#17212b';

  toast.textContent = message;
  toast.style.opacity = '1';

  if(duration > 0){
    shelfToastTimer = setTimeout(() => {
      toast.style.opacity = '0';
    }, duration);
  }
}


/* =========================================================
   SAVE / CLOUD SYNC
========================================================= */

async function save(){
  localStorage.setItem(KEY, JSON.stringify(books));

  clearTimeout(cloudSaveTimer);

  cloudSaveTimer = setTimeout(async () => {
    try {
      const { data: sessionData, error: sessionError } =
        await supabaseClient.auth.getSession();

      if (sessionError) throw sessionError;

      const user = sessionData.session?.user;
      if (!user) return;

      const { data: remoteBooks, error: fetchError } =
        await supabaseClient
          .from('books')
          .select('*')
          .eq('user_id', user.id);

      if (fetchError) throw fetchError;

      const usedIds = new Set();

      const cloudBooks = books.map(book => {

        if (!book.cloudId) {

          const isbn = String(book.isbn || '').trim();

          let match = isbn
            ? remoteBooks.find(row =>
                row.isbn &&
                row.isbn.trim() === isbn &&
                !usedIds.has(row.id)
              )
            : null;

          if (!match) {

            const title =
              String(book.title || '').trim().toLowerCase();

            const author =
              String(book.author || '').trim().toLowerCase();

            match = remoteBooks.find(row =>
              !usedIds.has(row.id) &&
              String(row.title || '').trim().toLowerCase() === title &&
              String(row.author || '').trim().toLowerCase() === author
            );
          }

          book.cloudId =
            match ? match.id : crypto.randomUUID();
        }

        usedIds.add(book.cloudId);

        return {
          id: book.cloudId,
          local_id: book.remoteLocalId || String(book.id),
          user_id: book.ownerId || user.id,
          isbn: book.isbn || null,
          title: book.title || 'Untitled',
          author: book.author || null,
          cover: book.cover || null,
          spine_image: book.spineImage || null,
          publisher: book.publisher || null,
          year: book.year ? String(book.year) : null,
          description: book.description || null,
          status: book.status || 'Owned',
          added: book.added || Date.now(),
          store: book.store || null,
          price: book.price || null,
          notes: book.notes || null,
          family_id:
            book.familyId !== undefined
              ? (book.familyId || null)
              : (remoteBooks.find(row => row.id === book.cloudId)?.family_id || null),
          personal_visible:
            book.personalVisible !== undefined
              ? book.personalVisible !== false
              : (remoteBooks.find(row => row.id === book.cloudId)?.personal_visible !== false)
        };
      });

      const ownCloudBooks = cloudBooks.filter(row => !books.some(book => book.cloudId === row.id && book.isSharedCopy));
      const sharedCloudBooks = cloudBooks.filter(row => books.some(book => book.cloudId === row.id && book.isSharedCopy));
      const matchedCount = ownCloudBooks.filter(row => remoteBooks.some(remote => remote.id === row.id)).length;

      if (
        remoteBooks.length > 0 &&
        matchedCount < remoteBooks.length
      ) {
        throw new Error(
          'Only ' + matchedCount + ' of ' + books.length +
          ' books matched. No cloud changes were made.'
        );
      }

      localStorage.setItem(KEY, JSON.stringify(books));

      if (ownCloudBooks.length) {
        const { error } = await supabaseClient.from('books').upsert(ownCloudBooks,{onConflict:'id'});
        if (error) throw error;
      }
      for(const sharedBook of sharedCloudBooks){
        const {id,user_id,local_id,family_id,personal_visible,...updates} = sharedBook;
        const {error} = await supabaseClient.from('books').update(updates).eq('id',id).eq('family_id',family_id);
        if(error) throw error;
      }

    } catch (error) {
      console.error('Cloud save failed:', error);
    }
  }, 800);
}


/* =========================================================
   NAVIGATION
========================================================= */

function scrollActiveScreenToTop(){

  const activeScreen =
    document.querySelector('.screen.active');

  window.scrollTo({
    top:0,
    behavior:'smooth'
  });

  if(activeScreen){

    activeScreen.scrollTo({
      top:0,
      behavior:'smooth'
    });

    // Also reset an independently scrollable content area
    // inside the active screen, if the layout uses one.
    activeScreen.querySelectorAll('*').forEach(element => {

      if(element.scrollHeight > element.clientHeight + 5){

        const style = getComputedStyle(element);

        if(
          style.overflowY === 'auto' ||
          style.overflowY === 'scroll'
        ){
          element.scrollTo({
            top:0,
            behavior:'smooth'
          });
        }
      }
    });
  }
}

function nav(id){
  const currentScreen =
    document.querySelector('.screen.active');

  // Tapping the already-active navigation item returns
  // the current screen to its top instead of doing nothing.
  if(currentScreen && currentScreen.id === id){
    scrollActiveScreenToTop();
    return;
  }

  $$('.screen')
    .forEach(x => x.classList.remove('active'));

  const destination = $('#'+id);
  if(!destination) return;

  destination.classList.add('active');

  $$('nav button')
    .forEach(x =>
      x.classList.toggle(
        'active',
        x.dataset.nav === id
      )
    );

  if(id !== 'scan')
    stopCamera();

  renderAll();

  if(id === 'family') loadFamily();

  window.scrollTo({
    top:0,
    behavior:'auto'
  });

  destination.scrollTop = 0;
}


/* =========================================================
   GENERAL HELPERS
========================================================= */

function esc(s=''){
  return String(s).replace(
    /[&<>"']/g,
    c => ({
      '&':'&amp;',
      '<':'&lt;',
      '>':'&gt;',
      '"':'&quot;',
      "'":'&#039;'
    }[c])
  );
}

function counts(){

  const personalBooks = books.filter(b => !b.isSharedCopy && b.personalVisible !== false);

  let o =
    personalBooks.filter(b => b.status === 'Owned').length;

  let w =
    personalBooks.filter(b => b.status === 'Want to Buy').length;

  let r =
    personalBooks.filter(b => b.status === 'Read').length;

  $('#bookCount').textContent = personalBooks.length;
  $('#ownedCount').textContent = o;
  $('#wantCount').textContent = w;
  $('#readCount').textContent = r;
}


/* =========================================================
   BOOK CARD
========================================================= */

function card(b){

  let cover = b.cover || '';

  if (cover) {

    return `
      <article class="book"
        onclick="showDetails('${b.id}')">

        <img
          class="cover"
          src="${esc(cover)}"
          alt="${esc(b.title)} cover"
          onerror="this.onerror=null;this.src='';this.outerHTML='<div class=\\'cover noCover\\'>Cover unavailable</div>';"
        >

        <div class="bookInfo">

          <div class="bookTitle">
            ${esc(b.title)}
          </div>

          <div class="author">
            ${esc(b.author || 'Unknown author')}
          </div>

          <span class="badge">
            ${esc(b.status || 'Owned')}
          </span>

        </div>
      </article>
    `;
  }

  return `
    <article class="book"
      onclick="showDetails('${b.id}')">

      <div class="cover noCover">
        No cover image
      </div>

      <div class="bookInfo">

        <div class="bookTitle">
          ${esc(b.title)}
        </div>

        <div class="author">
          ${esc(b.author || 'Unknown author')}
        </div>

        <span class="badge">
          ${esc(b.status || 'Owned')}
        </span>

      </div>
    </article>
  `;
}


/* =========================================================
   RENDER
========================================================= */

function renderAll(){

  counts();

  let recent =
    [...books.filter(b => b.personalVisible !== false)]
      .sort((a,b) => b.added - a.added)
      .slice(0,6);

  $('#recent').innerHTML =
    recent.length
      ? recent.map(card).join('')
      : `
        <div class="empty">
          <b>Your library is empty</b>
          Scan your first book to get started.
        </div>
      `;

  renderLibrary();

  $('#wantList').innerHTML =
    books
      .filter(b => b.personalVisible !== false)
      .filter(b => b.status === 'Want to Buy')
      .map(card)
      .join('')
      ||
      `
        <div class="empty">
          <b>No books on your list</b>
          <span>
            Scan a book and add it to Want to Buy.
          </span>
        </div>
      `;
}


/* =========================================================
   LIBRARY VIEW: COVER GRID OR REALISTIC BOOKSHELF
========================================================= */

function shelfColor(book){
  const source = String(book.title || book.id || 'Book');
  let hash = 0;
  for(let i=0;i<source.length;i++)
    hash = ((hash << 5) - hash + source.charCodeAt(i)) | 0;
  const hue = Math.abs(hash) % 360;
  return `hsl(${hue} 34% 35%)`;
}

function shelfSpineCard(book,index){
  const seed = String(book.id || book.title || index);
  let hash = 0;
  for(let i=0;i<seed.length;i++)
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  const width = 34 + Math.abs(hash % 19);
  const height = 148 + Math.abs((hash >> 4) % 62);
  const title = esc(book.title || 'Untitled');
  const author = esc(book.author || '');
  const custom = book.spineImage
    ? `<img class="shelfSpineImage" src="${esc(book.spineImage)}" alt="" onerror="this.style.display='none'">`
    : '';
  return `
    <button class="shelfBook ${book.spineImage ? 'hasCustomSpine' : ''}" type="button"
      style="--spine-width:${width}px;--spine-height:${height}px;--spine-color:${shelfColor(book)}"
      aria-label="Open ${title}"
      onclick="openShelfBook('${esc(book.id)}',this)">
      ${custom}
      <span class="shelfSpineTitle">${title}</span>
      ${author ? `<span class="shelfSpineAuthor">${author}</span>` : ''}
    </button>
  `;
}

function openShelfBook(id,element){
  if(element.classList.contains('pulling')) return;
  element.classList.add('pulling');
  setTimeout(() => showDetails(id), 360);
}

/* =========================================================
   LIBRARY SORTING
========================================================= */

function renderLibrary(){

  const list = $('#libraryList');

  const sortKey = 'bookshelfSortOrder';

  let sortSelect = $('#librarySort');

  if (!sortSelect) {

    sortSelect =
      document.createElement('select');

    sortSelect.id = 'librarySort';
    sortSelect.className = 'librarySort';

    sortSelect.setAttribute(
      'aria-label',
      'Sort library'
    );

    sortSelect.innerHTML = `
      <option value="addedDesc">
        Date Added – Newest First
      </option>

      <option value="addedAsc">
        Date Added – Oldest First
      </option>

      <option value="titleAsc">
        Title – A to Z
      </option>

      <option value="titleDesc">
        Title – Z to A
      </option>

      <option value="authorAsc">
        Author – A to Z
      </option>

      <option value="authorDesc">
        Author – Z to A
      </option>

      <option value="yearDesc">
        Publication Year – Newest First
      </option>

      <option value="yearAsc">
        Publication Year – Oldest First
      </option>
    `;

    sortSelect.style.cssText =
      'display:block;width:100%;max-width:280px;margin:0 0 12px;padding:10px;border-radius:8px;';

    list.parentNode.insertBefore(
      sortSelect,
      list
    );

    sortSelect.addEventListener(
      'change',
      () => {

        localStorage.setItem(
          sortKey,
          sortSelect.value
        );

        renderLibrary();
      }
    );
  }

  let viewToggle = $('#libraryViewToggle');
  if(!viewToggle){
    viewToggle = document.createElement('div');
    viewToggle.id = 'libraryViewToggle';
    viewToggle.className = 'libraryViewToggle';
    viewToggle.innerHTML = `
      <span>View</span>
      <button type="button" data-library-view="grid">▦ Cover Grid</button>
      <button type="button" data-library-view="shelf">▤ Bookshelf</button>
    `;
    sortSelect.parentNode.insertBefore(viewToggle,sortSelect);
    viewToggle.querySelectorAll('button').forEach(button => {
      button.addEventListener('click',() => {
        localStorage.setItem('bookshelfLibraryView',button.dataset.libraryView);
        renderLibrary();
      });
    });
  }

  const libraryView = localStorage.getItem('bookshelfLibraryView') || 'grid';
  viewToggle.querySelectorAll('button').forEach(button =>
    button.classList.toggle('active',button.dataset.libraryView === libraryView)
  );
  list.classList.toggle('bookShelfWall',libraryView === 'shelf');
  list.classList.toggle('bookgrid',libraryView !== 'shelf');

  sortSelect.value =
    localStorage.getItem(sortKey) ||
    'addedDesc';

  let q =
    ($('#search')?.value || '')
      .toLowerCase();

  let map = {
    owned:'Owned',
    want:'Want to Buy',
    read:'Read'
  };

  let arr =
    books
      .filter(b => b.personalVisible !== false)
      .filter(b =>
        currentFilter === 'all' ||
        b.status === map[currentFilter]
      )
      .filter(b =>
        (
          (b.title || '') +
          ' ' +
          (b.author || '') +
          ' ' +
          (b.isbn || '')
        )
        .toLowerCase()
        .includes(q)
      );

  const compareText = (a,b) =>
    String(a || '').localeCompare(
      String(b || ''),
      undefined,
      {
        sensitivity:'base',
        numeric:true
      }
    );

  switch(sortSelect.value){

    case 'titleAsc':
      arr.sort((a,b) =>
        compareText(a.title,b.title));
      break;

    case 'titleDesc':
      arr.sort((a,b) =>
        compareText(b.title,a.title));
      break;

    case 'authorAsc':
      arr.sort((a,b) =>
        compareText(a.author,b.author));
      break;

    case 'authorDesc':
      arr.sort((a,b) =>
        compareText(b.author,a.author));
      break;

    case 'addedAsc':
      arr.sort((a,b) =>
        Number(a.added || 0) -
        Number(b.added || 0));
      break;

    case 'addedDesc':
      arr.sort((a,b) =>
        Number(b.added || 0) -
        Number(a.added || 0));
      break;

    case 'yearAsc':
      arr.sort((a,b) =>
        Number(a.year || 0) -
        Number(b.year || 0));
      break;

    case 'yearDesc':
      arr.sort((a,b) =>
        Number(b.year || 0) -
        Number(a.year || 0));
      break;
  }

  if(!arr.length){
    list.innerHTML = `
      <div class="empty">
        <b>No matching books</b>
        <span>Try another search or scan a book.</span>
      </div>
    `;
  }else if(libraryView === 'shelf'){
    const rows = [];
    for(let i=0;i<arr.length;i+=9){
      rows.push(arr.slice(i,i+9));
    }
    list.innerHTML = rows.map((row,rowIndex) => `
      <div class="bookShelfRow" aria-label="Bookshelf row ${rowIndex+1}">
        ${row.map((book,index) => shelfSpineCard(book,index)).join('')}
      </div>
    `).join('');
  }else{
    list.innerHTML = arr.map(card).join('');
  }
}


/* =========================================================
   MANUAL COVER FEATURE
========================================================= */

/*
   Uploads a selected image file directly from the browser
   to the user's Supabase Storage folder.
*/

async function uploadManualCover(file){

  if(!file){
    throw new Error('No image selected.');
  }

  if(!file.type || !file.type.startsWith('image/')){
    throw new Error('Please select an image file.');
  }

  const MAX_SIZE = 8 * 1024 * 1024;

  if(file.size > MAX_SIZE){
    throw new Error('The selected image is larger than 8 MB.');
  }

  const {
    data: sessionData,
    error: sessionError
  } = await supabaseClient.auth.getSession();

  if(sessionError)
    throw sessionError;

  const user =
    sessionData.session?.user;

  if(!user){
    throw new Error(
      'You must be signed in to upload a cover.'
    );
  }

  let extension =
    file.name
      .split('.')
      .pop()
      .toLowerCase();

  if(!['jpg','jpeg','png','webp'].includes(extension)){

    if(file.type === 'image/png')
      extension = 'png';

    else if(file.type === 'image/webp')
      extension = 'webp';

    else
      extension = 'jpg';
  }

  const filename =
    `${user.id}/${crypto.randomUUID()}.${extension}`;

  const {
    error: uploadError
  } =
    await supabaseClient.storage
      .from('book-covers')
      .upload(
        filename,
        file,
        {
          contentType:
            file.type || 'image/jpeg',
          upsert:false
        }
      );

  if(uploadError)
    throw uploadError;

  const {
    data: publicUrl
  } =
    supabaseClient.storage
      .from('book-covers')
      .getPublicUrl(filename);

  if(!publicUrl?.publicUrl){
    throw new Error(
      'Could not create the cover URL.'
    );
  }

  return publicUrl.publicUrl;
}

function openCoverCamera(){

  const input =
    $('#manualCoverInput');

  if(!input){
    console.error(
      'manualCoverInput was not found in the HTML.'
    );
    alert(
      'The cover upload control is missing from the page.'
    );
    return;
  }

  input.setAttribute('accept','image/*');
  input.setAttribute('capture','environment');
  input.click();
}

function openCoverFilePicker(){

  const input =
    $('#manualCoverInput');

  if(!input){
    console.error(
      'manualCoverInput was not found in the HTML.'
    );
    alert(
      'The cover upload control is missing from the page.'
    );
    return;
  }

  input.setAttribute('accept','image/*');
  input.removeAttribute('capture');
  input.click();
}

/* =========================================================
   MANUAL COVER PHOTO CROPPING
========================================================= */

let cropperLibraryPromise = null;

async function loadCropperLibrary(){

  if(window.Cropper)
    return;

  if(!cropperLibraryPromise){

    cropperLibraryPromise = new Promise((resolve,reject) => {

      if(!document.getElementById('cropperCSS')){

        const css = document.createElement('link');
        css.id = 'cropperCSS';
        css.rel = 'stylesheet';
        css.href = 'https://cdn.jsdelivr.net/npm/cropperjs@1.6.2/dist/cropper.min.css';

        document.head.appendChild(css);
      }

      const script = document.createElement('script');

      script.src =
        'https://cdn.jsdelivr.net/npm/cropperjs@1.6.2/dist/cropper.min.js';

      script.onload = () =>
        window.Cropper
          ? resolve()
          : reject(new Error('Photo cropping library could not load.'));

      script.onerror = () =>
        reject(new Error('Could not load the photo cropping library.'));

      document.head.appendChild(script);
    });
  }

  return cropperLibraryPromise;
}


function cropManualCover(file, aspectRatio=2/3, cropTitle='Crop Book Cover', cropHint='Move and zoom the photo to fit the front cover.'){

  return new Promise(async (resolve,reject) => {

    let cropper = null;
    let objectUrl = null;
    let modal = null;
    let finished = false;

    const previousOverflow = document.body.style.overflow;

    function cleanup(result){

      if(finished) return;
      finished = true;

      if(cropper){
        cropper.destroy();
        cropper = null;
      }

      if(objectUrl)
        URL.revokeObjectURL(objectUrl);

      if(modal)
        modal.remove();

      document.body.style.overflow = previousOverflow;

      resolve(result);
    }

    try{

      await loadCropperLibrary();

      modal = document.createElement('div');

      modal.style.cssText = `
        position:fixed;
        inset:0;
        z-index:100000;
        background:rgba(0,0,0,.88);
        display:flex;
        align-items:center;
        justify-content:center;
        padding:12px;
        box-sizing:border-box;
      `;

      modal.innerHTML = `

        <div style="
          background:#fff;
          color:#17212b;
          width:100%;
          max-width:520px;
          max-height:95vh;
          overflow:auto;
          border-radius:16px;
          padding:16px;
          box-sizing:border-box;
        ">

          <h2 style="margin:0 0 8px;">
            ${esc(cropTitle)}
          </h2>

          <p style="
            font-size:14px;
            color:#68727a;
            margin:0 0 14px;
          ">
            ${esc(cropHint)}
          </p>

          <div style="
            width:100%;
            max-height:62vh;
            overflow:hidden;
            background:#222;
            border-radius:8px;
          ">

            <img
              id="coverCropImage"
              style="
                display:block;
                max-width:100%;
              "
            >

          </div>

          <div style="
            display:flex;
            gap:8px;
            margin-top:16px;
          ">

            <button
              id="coverCropCancel"
              class="secondary"
              style="flex:1;"
            >
              Cancel
            </button>

            <button
              id="coverCropRotate"
              class="secondary"
              style="flex:1;"
            >
              ↻ Rotate
            </button>

            <button
              id="coverCropUse"
              class="primary"
              style="flex:1;"
            >
              Use Photo
            </button>

          </div>

        </div>
      `;

      document.body.appendChild(modal);
      document.body.style.overflow = 'hidden';

      const image = modal.querySelector('#coverCropImage');

      objectUrl = URL.createObjectURL(file);

      image.onload = () => {

        try{

          cropper = new Cropper(image, {

            aspectRatio: aspectRatio,
            viewMode: 1,
            dragMode: 'move',
            autoCropArea: 0.92,
            responsive: true,
            restore: false,
            guides: true,
            center: true,
            highlight: false,
            background: false,
            movable: true,
            zoomable: true,
            zoomOnTouch: true,
            zoomOnWheel: false,
            rotatable: true,
            scalable: false,
            checkOrientation: true

          });

        }catch(error){

          cleanup(null);
          reject(error);
        }
      };

      image.onerror = () => {
        cleanup(null);
        reject(new Error('Could not open the selected photo.'));
      };

      image.src = objectUrl;

      modal.querySelector('#coverCropCancel')
        .onclick = () => cleanup(null);

      modal.querySelector('#coverCropRotate')
        .onclick = () => {
          if(cropper)
            cropper.rotate(90);
        };

      modal.querySelector('#coverCropUse')
        .onclick = () => {

          if(!cropper) return;

          const button =
            modal.querySelector('#coverCropUse');

          button.disabled = true;
          button.textContent = 'Preparing…';

          const canvasOptions = {
            imageSmoothingEnabled:true,
            imageSmoothingQuality:'high',
            fillColor:'#ffffff'
          };

          // Keep the fixed output dimensions for covers and manual spine
          // uploads, but allow Shelf Scan crops to have independent width
          // and height when aspectRatio is NaN.
          if(Number.isFinite(aspectRatio)){
            canvasOptions.width = 600;
            canvasOptions.height = Math.round(600 / aspectRatio);
          }

          const canvas = cropper.getCroppedCanvas(canvasOptions);

          canvas.toBlob(blob => {

            if(!blob){

              button.disabled = false;
              button.textContent = 'Use Photo';

              alert('Could not crop this photo. Please try again.');
              return;
            }

            const croppedFile = new File(
              [blob],
              'book-cover.jpg',
              {
                type:'image/jpeg',
                lastModified:Date.now()
              }
            );

            cleanup(croppedFile);

          },'image/jpeg',0.90);
        };

    }catch(error){

      if(!finished){
        if(modal)
          modal.remove();

        document.body.style.overflow = previousOverflow;

        if(objectUrl)
          URL.revokeObjectURL(objectUrl);

        finished = true;
      }

      reject(error);
    }
  });
}


async function handleManualCoverSelected(event){

  const input = event.target;
  const file = input.files && input.files[0];

  if(!file)
    return;

  const bookId = input.dataset.bookId;

  if(!bookId){
    alert('No book was selected.');
    input.value='';
    return;
  }

  const book = books.find(x => x.id === bookId);

  if(!book){
    alert('Could not find that book.');
    input.value='';
    return;
  }

  try{

    $('#detailsContent')
      .querySelectorAll('button')
      .forEach(btn => {
        btn.disabled = true;
      });

    showAppNotification(
      'Opening photo editor…',
      'info'
    );

    // Open cropping screen.
    const croppedFile =
      await cropManualCover(file);

    // User cancelled cropping.
    if(!croppedFile){
      showDetails(book.id);
      return;
    }

    showAppNotification(
      'Uploading cropped cover…',
      'info'
    );

    // Upload the cropped image using the existing
    // Supabase Storage upload function.
    const newCover =
      await uploadManualCover(croppedFile);

    book.cover = newCover;

    await save();

    showAppNotification(
      'Book cover saved successfully!',
      'success',
      3000
    );

    showDetails(book.id);

  }catch(error){

    console.error(
      'Manual cover upload failed:',
      error
    );

    alert(
      'Could not save the cover.\n\n' +
      (error.message || 'Unknown error')
    );

    showDetails(book.id);

  }finally{

    input.value='';
  }
}
async function uploadManualSpine(file){
  if(!file || !file.type || !file.type.startsWith('image/')) throw new Error('Please select an image file.');
  if(file.size>8*1024*1024) throw new Error('The selected image is larger than 8 MB.');
  const {data:sd,error:se}=await supabaseClient.auth.getSession(); if(se)throw se;
  const user=sd.session?.user; if(!user)throw new Error('You must be signed in to upload a spine image.');
  let ext=file.name.split('.').pop().toLowerCase(); if(!['jpg','jpeg','png','webp'].includes(ext))ext=file.type==='image/png'?'png':file.type==='image/webp'?'webp':'jpg';
  const path=user.id+'/spines/'+crypto.randomUUID()+'.'+ext;
  const {error}=await supabaseClient.storage.from('book-covers').upload(path,file,{contentType:file.type||'image/jpeg',upsert:false}); if(error)throw error;
  const {data}=supabaseClient.storage.from('book-covers').getPublicUrl(path); if(!data?.publicUrl)throw new Error('Could not create the spine image URL.'); return data.publicUrl;
}
function openSpineCamera(){const i=$('#manualSpineInput');if(i){i.setAttribute('accept','image/*');i.setAttribute('capture','environment');i.click();}}
function openSpineFilePicker(){const i=$('#manualSpineInput');if(i){i.setAttribute('accept','image/*');i.removeAttribute('capture');i.click();}}
async function handleManualSpineSelected(event){
  const input=event.target,file=input.files&&input.files[0];if(!file)return;
  const book=books.find(x=>x.id===input.dataset.bookId);if(!book){alert('Could not find that book.');input.value='';return;}
  try{
    $('#detailsContent').querySelectorAll('button').forEach(x=>x.disabled=true);
    showAppNotification('Preparing spine photo…','info');
    const cropped=await cropManualCover(file,1/5,'Crop Book Spine','Position the actual spine inside the narrow crop area.');
    if(!cropped){showDetails(book.id);return;}
    showAppNotification('Uploading spine image…','info');book.spineImage=await uploadManualSpine(cropped);await save();
    showAppNotification('Book spine image saved!','success',3000);showDetails(book.id);
  }catch(error){console.error('Book spine upload failed:',error);alert('Could not save the spine image.\n\n'+(error.message||'Unknown error'));showDetails(book.id);}
  finally{input.value='';}
}
async function removeBookSpine(id){const b=books.find(x=>x.id===id);if(!b||!b.spineImage)return;if(!confirm('Remove the custom spine image?'))return;b.spineImage='';await save();showDetails(id);}
/* =========================================================
   BOOK DETAILS
========================================================= */

function showDetails(id){

  let b = books.find(x => x.id === id);
  if(!b) return;

  // Return to the library where this book was opened.
  // Capture the position only when entering Details, not when refreshing
  // the details view after saving or changing a photo.
  const activeScreen = document.querySelector('.screen.active');
  if(activeScreen && activeScreen.id !== 'details'){
    detailsReturnScreen = b.isSharedCopy ? 'family' : 'library';
    detailsReturnScrollState = {
      windowY: window.scrollY,
      screen: activeScreen,
      screenTop: activeScreen.scrollTop,
      nested: [...activeScreen.querySelectorAll('*')]
        .filter(element => {
          const style = getComputedStyle(element);
          return (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
            element.scrollHeight > element.clientHeight + 5;
        })
        .map(element => ({element,top:element.scrollTop}))
    };
  }

  $('#detailsContent').innerHTML = `

    <div class="detailHero">

      ${
        b.cover
          ?
          `
          <img
            class="detailCover"
            src="${esc(b.cover)}"
            alt="${esc(b.title)} cover"
            onerror="this.onerror=null;this.src='';this.outerHTML='<div class=\\'detailCover noCover\\'>Cover unavailable</div>';"
          >
          `
          :
          `
          <div class="detailCover noCover">
            No cover
          </div>
          `
      }

      <div class="detailMeta">

        <h2>${esc(b.title)}</h2>

        <p><b>${esc(b.author || 'Unknown author')}</b></p>

        <p>ISBN: ${esc(b.isbn || '')}</p>

        <p>
          ${esc(b.publisher || '')}
          ${b.year ? '• ' + esc(b.year) : ''}
        </p>

      </div>

    </div>

    <div
      class="coverActions"
      style="display:flex;gap:8px;flex-wrap:wrap;margin:14px 0;"
    >

      <button class="action" onclick="openCoverCamera()">
        📷 Take Photo
      </button>

      <button class="action" onclick="openCoverFilePicker()">
        🖼️ Choose Photo
      </button>

      ${
        b.cover
          ?
          `
          <button class="action" onclick="removeBookCover('${b.id}')">
            Remove Cover
          </button>
          `
          :
          ''
      }

    </div>

    <input
      type="file"
      id="manualCoverInput"
      accept="image/*"
      style="display:none"
      data-book-id="${esc(b.id)}"
    >

    <section class="spineUploadPanel">
      <h3>Book Spine</h3>
      <div class="spineUploadPreview">
        ${b.spineImage ? `<img src="${esc(b.spineImage)}" alt="Custom book spine">` : `<div class="spineUploadPlaceholder"><b>${esc(b.title)}</b><small>Generated spine</small></div>`}
      </div>
      <p>Upload a photo of the actual book spine. Otherwise BookShelf will generate one using the title.</p>
      <div class="spineUploadButtons">
        <button class="action" onclick="openSpineCamera()">📷 Take Spine Photo</button>
        <button class="action" onclick="openSpineFilePicker()">🖼️ Choose Image</button>
        <button class="action" style="display:${b.spineImage ? 'block' : 'none'}" onclick="removeBookSpine('${b.id}')">Remove Image</button>
      </div>
      <input type="file" id="manualSpineInput" accept="image/*" style="display:none" data-book-id="${esc(b.id)}">
    </section>

    <div class="detailActions">

      <button class="action primaryAction" onclick="cycleStatus('${b.id}')">
        ${esc(b.status)}
      </button>

      <button class="action" onclick="removeBook('${b.id}')">
        Delete
      </button>

    </div>

    <div class="field">
      <label>Book Title</label>
      <input id="titleField" type="text" value="${esc(b.title || '')}" placeholder="Enter book title">
    </div>
<div class="field">
  <label>Author</label>
  <input
    id="authorField"
    type="text"
    value="${esc(b.author || '')}"
    placeholder="Enter author name"
  >
</div>
    <div class="field"><label>Publisher</label><input id="publisherField" value="${esc(b.publisher || '')}" placeholder="Publisher"></div>
    <div class="field"><label>Publication Year</label><input id="yearField" value="${esc(b.year || '')}" placeholder="Year"></div>
    <div class="field"><label>Description</label><textarea id="descriptionField" rows="4" placeholder="Book description">${esc(b.description || '')}</textarea></div>
    ${b.isSharedCopy ? '<div class="field"><small>This is a shared family book. All members can edit or delete it.</small></div>' : `
    <div class="field">
      <label>Book visibility</label>
      <select id="bookVisibility"
        style="width:100%;padding:11px;border:1px solid #ddd8d0;border-radius:9px;background:white;"
        ${!currentFamilyId ? 'disabled' : ''}>
        <option value="personal" ${!b.familyId ? 'selected' : ''}>Personal Library only</option>
        <option value="both" ${b.familyId && b.personalVisible !== false ? 'selected' : ''}>Personal + Family Library</option>
        <option value="family" ${b.familyId && b.personalVisible === false ? 'selected' : ''}>Family Library only</option>
      </select>
      ${!currentFamilyId
        ? '<small>Join or create a Family Library to share this book.</small>'
        : '<small>Choose where this book appears.</small>'}
    </div>`}

    <div class="field">
      <label>Where I bought it</label>
      <input
        id="storeField"
        value="${esc(b.store || '')}"
        placeholder="Bookstore, thrift store, etc."
      >
    </div>

    <div class="field">
      <label>Price paid</label>
      <input
        id="priceField"
        inputmode="decimal"
        value="${esc(b.price || '')}"
        placeholder="$0.00"
      >
    </div>

    <div class="field">
      <label>Personal notes</label>
      <textarea
        id="notesField"
        rows="4"
        placeholder="Notes about this book..."
      >${esc(b.notes || '')}</textarea>
    </div>

    <button
      class="primary big"
      style="margin-top:14px"
      onclick="saveDetails('${b.id}')"
    >
      Save Changes
    </button>
  `;

  const coverInput = $('#manualCoverInput');
  const spineInput = $('#manualSpineInput');
  if(spineInput) spineInput.addEventListener('change',handleManualSpineSelected);

  if(coverInput){
    coverInput.addEventListener(
      'change',
      handleManualCoverSelected
    );
  }

  nav('details');
}

async function removeBookCover(id){

  const book = books.find(x => x.id === id);
  if(!book) return;

  if(!confirm('Remove the cover image from this book?'))
    return;

  book.cover='';
  await save();
  showDetails(id);
}


/* =========================================================
   DETAILS SAVE / STATUS
========================================================= */

function saveDetails(id){

  let b = books.find(x => x.id === id);
  if(!b) return;

  b.title = $('#titleField').value.trim() || b.title;
  b.author = $('#authorField').value.trim();
  b.publisher = $('#publisherField').value.trim();
  b.year = $('#yearField').value.trim();
  b.description = $('#descriptionField').value.trim();
  b.store = $('#storeField').value;
  b.price = $('#priceField').value;
  b.notes = $('#notesField').value;

  if(currentFamilyId && !b.isSharedCopy && $('#bookVisibility')){
    const visibility = $('#bookVisibility').value;
    if(visibility === 'personal'){
      b.familyId = null;
      b.personalVisible = true;
    }else{
      b.familyId = currentFamilyId;
      b.personalVisible = visibility === 'both';
    }
  }

  save();

  showAppNotification(
    'Book details updated.',
    'success',
    2500
  );

  showDetails(id);
}

function cycleStatus(id){

  let b = books.find(x => x.id === id);
  if(!b) return;

  let s = [
    'Owned',
    'Want to Buy',
    'Reading',
    'Read'
  ];

  b.status =
    s[
      (s.indexOf(b.status) + 1) %
      s.length
    ];

  save();
  showDetails(id);
}


/* =========================================================
   DELETE BOOK
========================================================= */

async function removeBook(id){

  if(!confirm('Remove this book from your library?'))
    return;

  const book = books.find(x => x.id === id);
  if(!book) return;

  try{

    if(book.cloudId){

      const {
        data: sessionData,
        error: sessionError
      } = await supabaseClient.auth.getSession();

      if(sessionError)
        throw sessionError;

      const user = sessionData.session?.user;

      if(!user){
        throw new Error(
          'You must be signed in to delete this book.'
        );
      }

      let deleteQuery = supabaseClient.from('books').delete().eq('id',book.cloudId);
      if(!book.isSharedCopy) deleteQuery = deleteQuery.eq('user_id',user.id);
      const {error} = await deleteQuery;

      if(error)
        throw error;
    }

    books = books.filter(x => x.id !== id);
    if(book.isSharedCopy){
      familyBookRows = familyBookRows.filter(row => row.id !== book.cloudId);
      renderFamilyBooks();
      $('#familyBookCount').textContent = familyBookRows.length + ' shared book' + (familyBookRows.length === 1 ? '' : 's');
      nav('family');
    }else{
      save();
      nav('library');
    }

  }catch(error){

    console.error('Book deletion failed:', error);

    alert(
      'Could not delete this book. Please try again.'
    );
  }
}


/* =========================================================
   ISBN HELPERS
========================================================= */

function cleanISBN(v){
  return String(v || '')
    .replace(/[^0-9Xx]/g,'')
    .toUpperCase();
}

function isbn10to13(isbn){
  isbn = cleanISBN(isbn);
  if(isbn.length !== 10) return isbn;
  return '978' + isbn.slice(0,9);
}

function isbn13Check(s){

  let sum=0;

  for(let i=0;i<12;i++)
    sum += Number(s[i]) * (i % 2 ? 3 : 1);

  return String((10 - (sum % 10)) % 10) === s[12];
}

function normalizeISBN(isbn){

  isbn = cleanISBN(isbn);

  if(isbn.length === 10){
    let base = isbn10to13(isbn);
    if(/^\d{13}$/.test(base))
      return base;
  }

  return isbn;
}

function isDuplicate(isbn,title,author){

  const ni = normalizeISBN(isbn);

  return books.find(b => {

    const bi = normalizeISBN(b.isbn);

    if(
      ni &&
      /^\d{13}$/.test(ni) &&
      bi === ni
    ){
      return b;
    }
        return (
      title &&
      author &&
      b.title &&
      b.author &&
      b.title.toLowerCase().trim() === title.toLowerCase().trim() &&
      b.author.toLowerCase().trim() === author.toLowerCase().trim()
    );
  });
}


/* =========================================================
   GOOGLE BOOKS
========================================================= */

async function googleBooks(q){

  const url =
    'https://www.googleapis.com/books/v1/volumes' +
    '?maxResults=8&q=' +
    encodeURIComponent(q);

  const r = await fetch(url);

  if(!r.ok)
    throw new Error('Google Books unavailable');

  const d = await r.json();
  return d.items || [];
}

function gbToBook(item,ocr=''){

  const v = item.volumeInfo || {};
  const ids = v.industryIdentifiers || [];

  const isbn =
    (
      ids.find(x => x.type === 'ISBN_13') ||
      ids.find(x => x.type === 'ISBN_10') ||
      {}
    ).identifier || '';

  return {
    isbn: normalizeISBN(isbn),
    title: v.title || '',
    author: (v.authors || []).join(', '),
    cover: (
      v.imageLinks?.thumbnail ||
      v.imageLinks?.smallThumbnail ||
      ''
    ).replace(/^http:/,'https:') ||
      v.imageLinks?.smallThumbnail || '',
    publisher: v.publisher || '',
    year: v.publishedDate || '',
    description: v.description || '',
    ocr
  };
}


/* =========================================================
   BOOK LOOKUP
========================================================= */

async function lookup(isbn,statusChoice='Owned'){

  isbn = cleanISBN(isbn);

  const familyMatch = scanDestination === 'family'
    ? familyBookRows.find(book => normalizeISBN(book.isbn || '') === normalizeISBN(isbn))
    : null;

  if(familyMatch){
    await stopCamera();
    scanDestination='owned';
    nav('family');
    showAppNotification('This book is already in the Family Library.','info',4500);
    return;
  }

  if(isbn.length !== 10 && isbn.length !== 13){
    alert('Please enter a valid ISBN-10 or ISBN-13.');
    return;
  }

  let normalized = normalizeISBN(isbn);

  let existing = isDuplicate(normalized,'','');

  if(existing){

    if(scanDestination === 'family' && currentFamilyId){
      existing.familyId = currentFamilyId;
      existing.personalVisible = false;
      await save();
      await stopCamera();
      scanDestination='owned';
      nav('family');
      showAppNotification('Existing book added to the Family Library.','success',4500);
      return;
    }

    await stopCamera();
    showDetails(existing.id);

    alert(
      existing.status === 'Owned'
        ? 'You already have this book in your library.'
        : 'This book is already on your Want to Buy list.'
    );

    return;
  }

  $('#scanMsg').textContent =
    'ISBN confirmed — looking up book…';

  try{

    let item=null;

    try{
      let results = await googleBooks('isbn:' + normalized);
      item = results[0] || null;
    }catch(googleError){
      console.warn(
        'Google Books unavailable. Trying Open Library.',
        googleError
      );
    }

    let b;

    if(!item){

      let r = await fetch(
        'https://openlibrary.org/isbn/' +
        encodeURIComponent(normalized) +
        '.json'
      );

      if(!r.ok)
        throw new Error('Book not found');

      let d = await r.json();
      let desc='';
      let works = d.works?.[0]?.key;

      if(works){
        try{
          let wd = await (
            await fetch('https://openlibrary.org' + works + '.json')
          ).json();

          desc =
            typeof wd.description === 'string'
              ? wd.description
              : (wd.description?.value || '');
        }catch(e){}
      }

      b = {
        id: crypto.randomUUID(),
        isbn: normalized,
        title: d.title || 'Unknown title',
        author: (d.authors || [])
          .map(a => a.name || '')
          .filter(Boolean)
          .join(','),
        cover: `https://covers.openlibrary.org/b/isbn/${normalized}-L.jpg`,
        publisher: (d.publishers || [])[0] || '',
        year: d.publish_date || '',
        description: desc,
        status: statusChoice,
        added: Date.now(),
        store:'',
        price:'',
        notes:''
      };

    }else{

      b = gbToBook(item);
      b.id = crypto.randomUUID();
      b.status = statusChoice;
      b.added = Date.now();
      b.store='';
      b.price='';
      b.notes='';
    }

    if(b.cover){

      $('#scanMsg').textContent =
        'Saving book cover to your library…';

      try{

        const { data, error } =
          await supabaseClient.functions.invoke(
            'import-book-cover',
            {
              body:{coverUrl:b.cover}
            }
          );

        if(error)
          throw error;

        if(!data?.success || !data.cover){
          throw new Error(
            data?.error || 'Cover upload failed'
          );
        }

        b.cover = data.cover;

        console.log(
          'Book cover saved to Supabase:',
          b.cover
        );

      }catch(coverError){
        console.error(
          'Could not upload book cover:',
          coverError
        );
      }
    }

    if(scanDestination === 'family'){
      b.familyId = currentFamilyId;
      b.personalVisible = false;
    }

    books.unshift(b);
    await save();

    await stopCamera();
    const addedToFamily = scanDestination === 'family';
    scanDestination='owned';
    if(addedToFamily){
      nav('family');
      showAppNotification('Book added to the Family Library.','success',4000);
    }else{
      showDetails(b.id);
    }

  }catch(e){

    console.error('Book lookup failed:', e);

    $('#scanMsg').textContent =
      'Book not found. Try another angle or enter the ISBN manually.';

    alert(
      'I could not find that ISBN. Try the manual ISBN field or another edition.'
    );
  }
}


/* =========================================================
   BARCODE SCANNER
========================================================= */

function resetCandidate(){
  candidateISBN='';
  candidateHits=0;
  candidateSince=0;
}

async function startCamera(destination='owned'){

  scanDestination = destination;
  if(destination === 'family' && !currentFamilyId){
    showAppNotification('Create or join a Family Library first.','error',4000);
    return;
  }

  await stopCamera();
  nav('scan');

  scanLocked=false;
  resetCandidate();

  $('#scanMsg').textContent = 'Starting camera…';

  const oldVideo = $('#video');
  if(!oldVideo) return;

  oldVideo.style.display='none';

  const parent = oldVideo.parentElement;
  let prior = $('#zxing-video');

  if(prior)
    prior.remove();

  scanVideo = document.createElement('video');
  scanVideo.id = 'zxing-video';
  scanVideo.setAttribute('playsinline','true');
  scanVideo.setAttribute('autoplay','true');
  scanVideo.muted=true;
  scanVideo.style.cssText =
    'display:block;width:100%;height:100%;min-height:260px;object-fit:cover;border-radius:12px;background:#111';

  parent.appendChild(scanVideo);

  try{

    $('#scanMsg').textContent = 'Loading barcode reader…';

    const browserMod = await import(
      'https://cdn.jsdelivr.net/npm/@zxing/browser@0.1.5/+esm'
    );

    const libMod = await import(
      'https://cdn.jsdelivr.net/npm/@zxing/library@0.21.3/+esm'
    );

    const hints = new Map();

    hints.set(
      libMod.DecodeHintType.POSSIBLE_FORMATS,
      [
        libMod.BarcodeFormat.EAN_13,
        libMod.BarcodeFormat.EAN_8
      ]
    );

    hints.set(
      libMod.DecodeHintType.TRY_HARDER,
      true
    );

    zxingReader = new browserMod.BrowserMultiFormatReader(hints,120);

    const constraints = {
      audio:false,
      video:{
        facingMode:{ideal:'environment'},
        width:{ideal:1920},
        height:{ideal:1080},
        frameRate:{ideal:30,max:30},
        focusMode:'continuous'
      }
    };

    scannerControls =
      await zxingReader.decodeFromConstraints(
        constraints,
        scanVideo,
        (result,error) => {

          if(scanLocked || !result)
            return;

          const raw = result.getText();
          const isbn = cleanISBN(raw);

          if(isbn.length !== 13)
            return;

          const now = Date.now();

          if(
            isbn === candidateISBN &&
            now - candidateSince < 2200
          ){
            candidateHits++;
          }else{
            candidateISBN = isbn;
            candidateHits=1;
            candidateSince = now;
          }

          $('#scanMsg').textContent =
            `Barcode detected — confirming ISBN (${Math.min(candidateHits,2)}/2). Hold steady.`;

          if(candidateHits >= 2){
            scanLocked=true;
            $('#scanMsg').textContent =
              'ISBN confirmed. Looking up book…';
            lookup(isbn);
          }
        }
      );

    $('#scanMsg').textContent =
      'Center the whole barcode in the camera view. Hold steady; avoid glare and shadows.';

  }catch(e){

    console.error(e);

    $('#scanMsg').textContent =
      'Could not start the scanner. Check camera permission, then refresh. You can enter the ISBN manually below.';

    if(scanVideo){
      scanVideo.remove();
      scanVideo=null;
    }

    oldVideo.style.display='';
  }
}

async function stopCamera(){

  if(scannerControls){
    try{scannerControls.stop();}catch(e){}
    scannerControls=null;
  }

  if(zxingReader){
    try{zxingReader.reset();}catch(e){}
    zxingReader=null;
  }

  if(scanVideo){

    try{
      scanVideo.pause();

      if(scanVideo.srcObject){
        scanVideo.srcObject
          .getTracks()
          .forEach(t => t.stop());
      }
    }catch(e){}

    scanVideo.remove();
    scanVideo=null;
  }

  const oldVideo = $('#video');

  if(oldVideo){
    oldVideo.srcObject=null;
    oldVideo.style.display='';
  }

  resetCandidate();
  scanLocked=false;
}


/* =========================================================
   SHELF SCAN
========================================================= */

function setShelfStatus(msg,pct){
  $('#shelfStatus').textContent = msg;
  $('#shelfProgress').style.width = (pct || 0) + '%';
}

function imageFromFile(file){

  return new Promise((res,rej) => {

    const u = URL.createObjectURL(file);
    const im = new Image();

    im.onload = () => {
      URL.revokeObjectURL(u);
      res(im);
    };

    im.onerror = rej;
    im.src=u;
  });
}

function canvasFromImage(im,maxW=1500){

  const scale = Math.min(1,maxW / im.naturalWidth);
  const c = document.createElement('canvas');

  c.width = Math.round(im.naturalWidth * scale);
  c.height = Math.round(im.naturalHeight * scale);

  c.getContext('2d').drawImage(
    im,0,0,c.width,c.height
  );

  return c;
}

function rotateCanvas(src,deg){

  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  const r = Math.abs(deg) % 180 === 90;

  c.width = r ? src.height : src.width;
  c.height = r ? src.width : src.height;

  ctx.translate(c.width / 2,c.height / 2);
  ctx.rotate(deg * Math.PI / 180);
  ctx.drawImage(src,-src.width / 2,-src.height / 2);

  return c;
}

async function ocrWords(c,rotation){

  const rc = rotateCanvas(c,rotation);

  const result = await shelfWorker.recognize(
    rc,
    {rotateAuto:true}
  );

  const words = (result.data.words || [])
    .filter(w =>
      w.text &&
      w.text.trim() &&
      w.confidence >= 18
    );

  return {rotation,canvas:rc,words,result};
}

function cleanOCR(s){

  return String(s || '')
    .replace(/[^A-Za-z0-9À-ÿ'&:,\- ]/g,' ')
    .replace(/\s+/g,' ')
    .trim();
}

function scoreText(a,b){

  a = cleanOCR(a).toLowerCase();
  b = cleanOCR(b).toLowerCase();

  if(!a || !b) return 0;

  const at = new Set(a.split(/\s+/).filter(x => x.length > 2));
  const bt = new Set(b.split(/\s+/).filter(x => x.length > 2));

  let hit=0;
  at.forEach(x => {if(bt.has(x)) hit++;});

  return hit / Math.max(1,Math.min(at.size,bt.size));
}

function clusterWords(words,canvas){

  let arr = words
    .map(w => ({
      x:(w.bbox.x0 + w.bbox.x1) / 2,
      y:(w.bbox.y0 + w.bbox.y1) / 2,
      w:w.bbox.x1 - w.bbox.x0,
      h:w.bbox.y1 - w.bbox.y0,
      text:cleanOCR(w.text),
      conf:w.confidence
    }))
    .filter(x => x.text.length >= 2);

  arr.sort((a,b) => a.x - b.x);

  const groups=[];
  const tolerance = Math.max(28,canvas.width * .035);

  for(const item of arr){

    let g = groups[groups.length - 1];

    if(!g || item.x - g.maxX > tolerance){
      groups.push({
        minX:item.x,
        maxX:item.x,
        items:[item]
      });
    }else{
      g.items.push(item);
      g.maxX = Math.max(g.maxX,item.x);
    }
  }

  let merged=[];

  for(const g of groups){

    const width = g.maxX - g.minX;
    const count = g.items.length;

    if(count >= 2 || width > 30){

      const prev = merged[merged.length - 1];

      if(
        prev &&
        g.minX - prev.maxX < Math.max(35,canvas.width * .045)
      ){
        prev.items.push(...g.items);
        prev.maxX = Math.max(prev.maxX,g.maxX);
      }else{
        merged.push({
          minX:g.minX,
          maxX:g.maxX,
          items:g.items
        });
      }
    }
  }

  return merged;
}

function cropGroup(c,g){

  const xs = g.items.map(x => x.x);
  const ys = g.items.map(x => x.y);

  const minX = Math.max(
    0,
    Math.floor(
      Math.min(...xs) - Math.max(45,c.width * .035)
    )
  );

  const maxX = Math.min(
    c.width,
    Math.ceil(
      Math.max(...xs) + Math.max(45,c.width * .035)
    )
  );

  const minY = Math.max(
    0,
    Math.floor(
      Math.min(...ys) - Math.max(55,c.height * .04)
    )
  );

  const maxY = Math.min(
    c.height,
    Math.ceil(
      Math.max(...ys) + Math.max(55,c.height * .04)
    )
  );

  const out = document.createElement('canvas');
  out.width = maxX - minX;
  out.height = maxY - minY;

  out.getContext('2d').drawImage(
    c,
    minX,
    minY,
    out.width,
    out.height,
    0,
    0,
    out.width,
    out.height
  );

  return out;
}

function combineCandidateText(items){
  return cleanOCR(items.map(x => x.text).join(' '));
}

async function identifySpines(base){

  const rotations = [0,90,-90];
  let clusters=[];

  for(let i=0;i<rotations.length;i++){

    setShelfStatus(
      `Reading shelf text (${i+1}/${rotations.length})…`,
      20 + i * 15
    );

    const r = await ocrWords(base,rotations[i]);

    clusters.push({
      rotation:r.rotation,
      canvas:r.canvas,
      groups:clusterWords(r.words,r.canvas)
    });
  }

  clusters.sort((a,b) => b.groups.length - a.groups.length);

  const chosen = clusters[0];
  const results=[];

  for(let i=0;i<Math.min(chosen.groups.length,20);i++){

    const g = chosen.groups[i];
    const raw = combineCandidateText(g.items);

    if(raw.length < 3)
      continue;

    const crop = cropGroup(chosen.canvas,g);
    results.push({raw,crop});
  }

  return results;
}

async function searchShelfText(raw){

  const words = raw.split(/\s+/).filter(w => w.length > 2);
  const queries=[];

  if(words.length >= 2)
    queries.push(words.slice(0,7).join(' '));

  if(words.length > 7)
    queries.push(words.slice(-7).join(' '));

  let items=[];

  for(const q of queries){
    try{
      items.push(...await googleBooks(q));
    }catch(e){
      console.warn('Google Books Shelf Scan search failed:',e);
    }
  }

  const unique=[];
  const seen=new Set();

  for(const it of items){

    const id = it.id || JSON.stringify(it.volumeInfo);

    if(!seen.has(id)){
      seen.add(id);
      unique.push(it);
    }
  }

  unique.sort((a,b) => {

    const av = a.volumeInfo || {};
    const bv = b.volumeInfo || {};

    const as = scoreText(
      raw,
      (av.title || '') + ' ' + (av.authors || []).join(' ')
    );

    const bs = scoreText(
      raw,
      (bv.title || '') + ' ' + (bv.authors || []).join(' ')
    );

    return bs - as;
  });

  const results = unique.slice(0,4).map(it => gbToBook(it,raw));

  if(results.some(b => b.cover))
    return results;

  try{

    const searchUrl =
      'https://openlibrary.org/search.json?q=' +
      encodeURIComponent(raw) +
      '&limit=5';

    const response = await fetch(searchUrl);

    if(response.ok){

      const data = await response.json();

      const match = data.docs?.find(
        item => item.cover_i || item.isbn?.length
      );

      if(match){

        let isbn='';

        if(Array.isArray(match.isbn)){
          isbn =
            match.isbn.find(x => String(x).length === 13) ||
            match.isbn[0] ||
            '';
        }

        const title = match.title || '';

        const author = Array.isArray(match.author_name)
          ? match.author_name.join(', ')
          : '';

        let cover='';

        if(match.cover_i){
          cover = `https://covers.openlibrary.org/b/id/${match.cover_i}-L.jpg`;
        }else if(isbn){
          cover = `https://covers.openlibrary.org/b/isbn/${normalizeISBN(isbn)}-L.jpg`;
        }

        if(title || author || cover){

          return [{
            isbn:normalizeISBN(isbn),
            title,
            author,
            cover,
            publisher:Array.isArray(match.publisher)
              ? match.publisher[0] || ''
              : '',
            year:match.first_publish_year
              ? String(match.first_publish_year)
              : '',
            description:'',
            raw
          }];
        }
      }
    }

  }catch(e){
    console.warn('Open Library Shelf Scan fallback failed:',e);
  }

  return results;
}


/* =========================================================
   SHELF PROCESS
========================================================= */

async function shelfProcess(file){

  $('#shelfWork').classList.remove('hidden');
  $('#shelfResults').innerHTML='';
  $('#ocrDebug').classList.add('hidden');

  shelfCandidates=[];

  try{

    setShelfStatus('Preparing shelf photo…',10);

    const im = await imageFromFile(file);
    const base = canvasFromImage(im,1500);
    const imageData = base.toDataURL('image/jpeg',0.85);
    shelfSourceImage = imageData;

    $('#shelfPreview').src = imageData;

    setShelfStatus('AI is examining your bookshelf…',30);

    const response = await fetch(
      'https://bookshelf-ai.shanksvr.workers.dev',
      {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({
          image:imageData,
          mimeType:'image/jpeg'
        })
      }
    );

    const result = await response.json();

    if(!response.ok){
      throw new Error(
        result.details ||
        result.error ||
        'AI recognition failed'
      );
    }

    if(!result.success || !Array.isArray(result.books)){
      throw new Error('Unexpected response from AI service.');
    }

    const shelfBooks = result.books;
    let debug=[];

    setShelfStatus(
      `AI identified ${shelfBooks.length} possible books. Checking book database…`,
      60
    );

    for(let i=0;i<shelfBooks.length;i++){

      const book = shelfBooks[i];
      const title = (book.title || '').trim();
      const author = (book.author || '').trim();

      if(!title) continue;

      const raw =
        book.evidence ||
        `${title}${author ? ' — ' + author : ''}`;

      debug.push(
        `Book ${i + 1}: ${title} — ${author} (AI confidence: ${book.confidence}%)`
      );

      setShelfStatus(
        `Looking up ${i + 1} of ${shelfBooks.length}: ${title}…`,
        60 + ((i + 1) / Math.max(shelfBooks.length,1)) * 35
      );

      const matches = await searchShelfText(`${title} ${author}`);

      if(matches.length){

        const best = matches[0];

        const score = scoreText(
          `${title} ${author}`,
          `${best.title} ${best.author}`
        );

        const existing = isDuplicate(
          best.isbn || book.isbn,
          best.title,
          best.author
        );

        shelfCandidates.push({
          ...best,
          raw,
          score,
          aiConfidence:book.confidence,
          existing,
          selected:!existing || existing.status === 'Want to Buy'



                  });

      }else{

        shelfCandidates.push({
          title,
          author,
          isbn:book.isbn || '',
          cover:'',
          raw,
          score:0,
          aiConfidence:book.confidence,
          selected:false,
          needsSearch:true
        });
      }
    }

    setShelfStatus(
      `Done — ${shelfCandidates.length} possible books identified.`,
      100
    );

    $('#ocrDebug').innerHTML = `
      <div class="debugBox">
        <details>
          <summary>Show AI recognition results</summary>
          <div class="debugText">${esc(debug.join('\n'))}</div>
        </details>
      </div>
    `;

    $('#ocrDebug').classList.remove('hidden');
    renderShelfResults();

  }catch(e){

    console.error(e);

    setShelfStatus('Shelf scan could not complete.',0);

    $('#shelfResults').innerHTML = `
      <div class="empty">
        <b>Could not scan this photo</b>
        <span>${esc(e.message || 'Please try again.')}</span>
      </div>
    `;
  }
}


/* =========================================================
   SHELF RESULTS
========================================================= */

function renderShelfResults(){

  if(!shelfCandidates.length){

    $('#shelfResults').innerHTML = `
      <div class="empty">
        <b>No book regions detected</b>
        <span>Try moving closer so the spines fill more of the photo.</span>
      </div>
    `;

    return;
  }

  let html = `
    <div class="shelfToolbar">
      <button onclick="selectAllShelf(true)">Select all</button>
      <button onclick="selectAllShelf(false)">Clear all</button>
    </div>
  `;

  shelfCandidates.forEach((b,i) => {

    let conf =
      b.score >= .55
        ? 'High confidence'
        : b.score >= .3
          ? 'Possible match'
          : 'Low confidence';

    let cl =
      b.score >= .55
        ? 'confHigh'
        : b.score >= .3
          ? 'confMed'
          : 'confLow';

    let state =
      b.existing
        ? (
            b.existing.status === 'Owned'
              ? 'Already in your library'
              : 'Already on Want to Buy'
          )
        : '';

    html += `
      <div class="resultCard">
        <div class="resultTop">

          ${
            b.cover
              ? `<img class="resultCover" src="${esc(b.cover)}">`
              : `<div class="resultCover noCover">No cover</div>`
          }

          <div class="resultInfo">

            <div class="resultTitle">
              ${esc(b.title || 'Possible book match')}
            </div>

            <div class="resultAuthor">
              ${esc(b.author || '')}
            </div>

            <span class="confidence ${cl}">
              ${conf}
            </span>

            ${
              state
                ? `<div class="resultAuthor"><b>${esc(state)}</b></div>`
                : ''
            }

          </div>
        </div>

        <div class="ocrRead">
          Read: ${esc(b.raw)}
        </div>

        <div class="resultActions">

          <button class="searchBtn" onclick="useShelfSpinePhoto(${i})">${b.spineImage ? '✓ Update Spine Photo' : '📷 Use Spine Photo'}</button>

          ${
            `<button class="addBtn" onclick="toggleShelf(${i})">${b.selected ? '✓ Selected' : (b.existing && b.existing.status === 'Owned' ? 'Select for Family' : 'Select')}</button>`
          }

          ${
            b.needsSearch
              ? `<button class="searchBtn" onclick="manualShelfSearch(${i})">Search</button>`
              : `
                <button class="searchBtn" onclick="toggleShelf(${i})">
                  ${b.selected ? 'Deselect' : 'Select'}
                </button>
              `
          }

        </div>
      </div>
    `;
  });

  html += shelfFamilyMode
    ? `<button id="shelfAddFamily" class="primary big" onclick="addSelectedShelf('family')" style="margin-top:8px" ${currentFamilyId ? '' : 'disabled'}>Add Selected to Family Library</button>`
    : `
      <button id="shelfAddSelected" class="primary big" onclick="addSelectedShelf('owned')" style="margin-top:8px">Add Selected to Owned</button>
      <button id="shelfAddFamily" class="primary big" onclick="addSelectedShelf('family')" style="margin-top:8px" ${currentFamilyId ? '' : 'disabled'}>Add Selected to Family Library</button>
      ${currentFamilyId ? `<button id="shelfAddBoth" class="big" onclick="addSelectedShelf('both')" style="margin-top:8px">Add to Both Libraries</button>` : '<p class="muted">Create or join a Family Library before adding scanned books to it.</p>'}
    `;

  $('#shelfResults').innerHTML = html;
}

async function useShelfSpinePhoto(i){

  const candidate = shelfCandidates[i];
  if(!candidate || !shelfSourceImage){
    showAppNotification('Take or choose a Shelf Scan photo first.','error',3500);
    return;
  }

  try{
    showAppNotification('Opening spine photo editor…','info');

    const response = await fetch(shelfSourceImage);
    const blob = await response.blob();
    const sourceFile = new File([blob],'shelf-scan.jpg',{type:'image/jpeg'});

    const cropped = await cropManualCover(
      sourceFile,
      NaN,
      'Crop Book Spine',
      'Move and zoom the shelf photo until this book’s spine fills the narrow crop area.'
    );

    if(!cropped) return;

    showAppNotification('Uploading spine photo…','info');
    const spineUrl = await uploadManualSpine(cropped);

    const existing = isDuplicate(
      candidate.isbn || '',
      candidate.title || '',
      candidate.author || ''
    );

    if(existing){
      existing.spineImage = spineUrl;
    }else{
      candidate.spineImage = spineUrl;
    }

    await save();
    renderShelfResults();

    showAppNotification(
      existing ? 'Spine photo saved to the book in your library.' : 'Spine photo saved. It will be added with this book.',
      'success',
      4500
    );

  }catch(error){
    console.error('Shelf Scan spine photo failed:',error);
    showAppNotification(
      'Could not save the spine photo: ' + (error.message || 'Unknown error'),
      'error',
      6000
    );
  }
}

function toggleShelf(i){

  shelfCandidates[i].selected = !shelfCandidates[i].selected;
  renderShelfResults();
}

function selectAllShelf(v){

  shelfCandidates.forEach(x => {

    x.selected=v;
  });

  renderShelfResults();
}

function manualShelfSearch(i){

  const q = prompt(
    'Enter the title or author for this book:',
    shelfCandidates[i].raw || ''
  );

  if(!q) return;

  googleBooks(q)
    .then(items => {

      if(!items.length){
        alert('No matches found.');
        return;
      }

      const b = gbToBook(items[0],shelfCandidates[i].raw);

      b.score = scoreText(
        shelfCandidates[i].raw,
        b.title + ' ' + b.author
      );

      b.existing = isDuplicate(
        b.isbn,
        b.title,
        b.author
      );

      b.selected = !b.existing;
      shelfCandidates[i]=b;

      renderShelfResults();

    })
    .catch(() => alert('Book search failed.'));
}


/* =========================================================
   ADD SHELF BOOKS
========================================================= */

async function addSelectedShelf(destination='owned'){

  // Prevent accidental double-clicks while uploads are running.
  if(shelfAddInProgress)
    return;

  if((destination === 'family' || destination === 'both') && !currentFamilyId){
    showAppNotification('Create or join a Family Library first.','error',4000);
    return;
  }

  const selected =
    shelfCandidates.filter(b => b.selected === true);

  if(!selected.length){
    showAppNotification(
      'Select at least one book to add.',
      'error',
      3000
    );
    return;
  }

  shelfAddInProgress = true;

  const addButton = $('#shelfAddSelected');
  const familyButton = $('#shelfAddFamily');
  const bothButton = $('#shelfAddBoth');
  [addButton,familyButton,bothButton].forEach(button => { if(button) button.disabled = true; });
  if(addButton) addButton.textContent = 'Adding…';

  let added=0;
  let moved=0;
  let skipped=0;
  let coverUploads=0;
  let coverFailures=0;

  try{

    showAppNotification(
      `Adding ${selected.length} selected book${selected.length === 1 ? '' : 's'}… Please wait.`,
      'info'
    );

    setShelfStatus(
      `Adding ${selected.length} selected book${selected.length === 1 ? '' : 's'} to your library…`,
      5
    );

    for(let i=0;i<selected.length;i++){

      const b = selected[i];

      if(!b.title || !String(b.title).trim()){
        skipped++;
        continue;

            }

      const existing = isDuplicate(
        b.isbn || '',
        b.title || '',
        b.author || ''
      );

      if(existing){
        if(destination === 'family' || destination === 'both'){
          existing.familyId = currentFamilyId;
          existing.personalVisible = destination === 'both';
          added++;
        }else if(existing.status === 'Want to Buy'){
          existing.status='Owned'; existing.added=Date.now(); moved++;
        }else if(existing.status === 'Owned'){
          skipped++;
        }else{
          existing.status='Owned'; existing.added=Date.now(); moved++;
        }
        continue;
      }

      const newBook = {
        id:crypto.randomUUID(),
        isbn:normalizeISBN(b.isbn || ''),
        title:String(b.title || '').trim(),
        author:String(b.author || 'Unknown author').trim(),
        cover:b.cover || '',
        spineImage:b.spineImage || '',
        publisher:b.publisher || '',
        year:b.year || '',
        description:b.description || '',
        status:'Owned',
        familyId: destination === 'owned' ? null : currentFamilyId,
        personalVisible: destination !== 'family',
        added:Date.now(),
        store:'',
        price:'',
        notes:b.raw
          ? `Added from Shelf Scan. Scan text: ${b.raw}`
          : ''
      };

      if(newBook.cover){

        const progress =
          Math.round(((i + 1) / selected.length) * 90);

        const message =
          `Uploading cover ${i + 1} of ${selected.length}: ${newBook.title}`;

        setShelfStatus(message,progress);

        showAppNotification(
          message,
          'info'
        );

        try{

          const {data,error} =
            await supabaseClient.functions.invoke(
              'import-book-cover',
              {
                body:{
                  coverUrl:newBook.cover
                }
              }
            );

          if(error)
            throw error;

          if(!data?.success || !data.cover){
            throw new Error(
              data?.error || 'Cover upload failed'
            );
          }

          newBook.cover=data.cover;
          coverUploads++;

        }catch(coverError){

          coverFailures++;

          console.error(
            'Could not upload Shelf Scan cover:',
            newBook.title,
            coverError
          );
        }
      }

      books.unshift(newBook);
      added++;
    }

    // save() stores locally immediately and queues the existing
    // debounced Supabase library sync.
    await save();
    renderAll();

    setShelfStatus(
      destination === 'family' ? 'Books added to the Family Library. Cloud sync is being queued…' :
      destination === 'both' ? 'Books added to both libraries. Cloud sync is being queued…' :
      'Books added to your library. Cloud sync is being queued…',
      100
    );

    const destinationLabel = destination === 'family' ? 'the Family Library' : destination === 'both' ? 'both libraries' : 'Owned';

    const summary =
      `${added} book${added === 1 ? '' : 's'} added to ${destinationLabel}.` +
      (moved
        ? ` ${moved} existing book${moved === 1 ? '' : 's'} moved to Owned.`
        : '') +
      (skipped
        ? ` ${skipped} skipped.`
        : '') +
      (coverUploads
        ? ` ${coverUploads} cover${coverUploads === 1 ? '' : 's'} saved to Supabase.`
        : '') +
      (coverFailures
        ? ` ${coverFailures} cover upload${coverFailures === 1 ? '' : 's'} could not be saved; the books were still added.`
        : '');

    showAppNotification(
      summary,
      coverFailures ? 'error' : 'success',
      6000
    );

    nav(destination === 'family' ? 'family' : 'library');

  }catch(error){

    console.error('Shelf Scan add failed:',error);

    showAppNotification(
      'There was a problem adding the selected books. Check the console for details.',
      'error',
      6000
    );

  }finally{

    shelfAddInProgress = false;

    const button = $('#shelfAddSelected');
    const family = $('#shelfAddFamily');
    const both = $('#shelfAddBoth');
    if(button){ button.disabled = false; button.textContent = 'Add Selected to Owned'; }
    if(family) family.disabled = !currentFamilyId;
    if(both) both.disabled = !currentFamilyId;
  }
}


/* =========================================================
   SUPABASE ACCOUNT LOGIN
========================================================= */

function showAuthStatus(message,isError=false){

  const status = document.querySelector('#authStatus');
  if(!status) return;

  status.textContent = message;
  status.style.color = isError ? '#a33' : '#68727a';
}

async function showAppAfterLogin(){

  try{

    const {
      data:sessionData,
      error:sessionError
    } = await supabaseClient.auth.getSession();

    if(sessionError)
      throw sessionError;

    const user = sessionData.session?.user;
    if(!user) return;

    KEY = `bookshelf_books_${user.id}`;

    $('#accountEmail').textContent =
      user.email || 'Email unavailable';

    $('#settingsEmail').textContent =
      user.email || 'Email unavailable';

    books=[];

    const {data:cloudBooks,error} =
      await supabaseClient
        .from('books')
        .select('*')
        .eq('user_id',user.id);

    if(error)
      throw error;

    books = cloudBooks.map(book => ({
      id:book.local_id || book.id,
      cloudId:book.id,
      ownerId:book.user_id,
      isSharedCopy:false,
      isbn:book.isbn,
      title:book.title,
      author:book.author,
      cover:book.cover,
      spineImage:book.spine_image || '',
      publisher:book.publisher,
      year:book.year,
      description:book.description,
      status:book.status,
      added:book.added,
      store:book.store,
      price:book.price,
      notes:book.notes,
      familyId:book.family_id || null,
      personalVisible:book.personal_visible !== false
    }));

    localStorage.setItem(KEY,JSON.stringify(books));

    startRealtimeSync(user);

    // Load family membership in the background so book visibility
    // controls are ready even before the Family screen is opened.
    loadFamily();

    document.body.classList.remove('auth-locked');

    document.querySelectorAll('.screen')
      .forEach(x => x.classList.remove('active'));

    $('#home').classList.add('active');

    $$('nav button')
      .forEach(x =>
        x.classList.toggle(
          'active',
          x.dataset.nav === 'home'
        )
      );

    renderAll();

  }catch(error){

    console.error('Cloud library download failed:',error);

    alert(
      'Could not load your cloud library. Please try again.'
    );
  }
}

function showLoginScreen(){

  document.body.classList.add('auth-locked');

  document.querySelectorAll('.screen')
    .forEach(x => x.classList.remove('active'));

  $('#auth').classList.add('active');
}

async function signIn(){

  const email = $('#authEmail').value.trim();
  const password = $('#authPassword').value;

  if(!email || !password){
    showAuthStatus('Enter your email and password.',true);
    return;
  }

  $('#signInBtn').disabled=true;
  showAuthStatus('Signing in…');

  try{

    const {error} =
      await supabaseClient.auth.signInWithPassword({
        email,
        password
      });

    if(error)
      throw error;

    showAppAfterLogin();
    showAuthStatus('');

  }catch(error){

    showAuthStatus(
      error.message || 'Could not sign in.',
      true
    );

  }finally{

    $('#signInBtn').disabled=false;
  }

}

async function createAccount(){

  const email = $('#authEmail').value.trim();
  const password = $('#authPassword').value;

  if(!email || !password){
    showAuthStatus(
      'Enter your email and password to create your account.',
      true
    );
    return;
  }

  if(password.length < 6){
    showAuthStatus(
      'Use a password with at least 6 characters.',
      true
    );
    return;
  }

  $('#createAccountBtn').disabled=true;
  showAuthStatus('Creating your account…');

  try{

    const {data,error} =
      await supabaseClient.auth.signUp({
        email,
        password
      });

    if(error)
      throw error;

    if(data.session){
      showAppAfterLogin();
      showAuthStatus('');
    }else{
      showAuthStatus(
        'Account created. Check your email for the confirmation link, then return here and sign in.'
      );
    }

  }catch(error){

    showAuthStatus(
      error.message || 'Could not create your account.',
      true
    );

  }finally{

    $('#createAccountBtn').disabled=false;
  }
}


async function forgotPassword(){

  const email = $('#authEmail').value.trim();

  if(!email){
    showAuthStatus('Enter your email address first.', true);
    return;
  }

  showAuthStatus('Sending password reset email…');

  try{

    const { error } =
      await supabaseClient.auth.resetPasswordForEmail(
        email,
        {
         redirectTo: 'https://shanksvr-bot.github.io/BookShelf-/'
        }
      );

    if(error)
      throw error;

    showAuthStatus(
      'Password reset email sent. Check your email.'
    );

  }catch(error){

    showAuthStatus(
      error.message || 'Could not send password reset email.',
      true
    );
  }
}
async function resetPassword(){

  const password = $('#newPassword').value;
  const confirmPassword = $('#confirmPassword').value;

  if(!password || !confirmPassword){
    $('#resetStatus').textContent =
      'Enter your new password twice.';
    $('#resetStatus').style.color = '#a33';
    return;
  }

  if(password.length < 6){
    $('#resetStatus').textContent =
      'Use a password with at least 6 characters.';
    $('#resetStatus').style.color = '#a33';
    return;
  }

  if(password !== confirmPassword){
    $('#resetStatus').textContent =
      'The passwords do not match.';
    $('#resetStatus').style.color = '#a33';
    return;
  }

  $('#resetPasswordBtn').disabled = true;

  $('#resetStatus').textContent =
    'Updating your password…';
  $('#resetStatus').style.color = '#68727a';

  try{

    const { error } =
      await supabaseClient.auth.updateUser({
        password
      });

    if(error)
      throw error;

    $('#resetStatus').textContent =
      'Password changed successfully. You can now sign in.';
    $('#resetStatus').style.color = '#68727a';

    $('#newPassword').value = '';
    $('#confirmPassword').value = '';

    setTimeout(() => {
      showLoginScreen();
    }, 2000);

  }catch(error){

    $('#resetStatus').textContent =
      error.message || 'Could not reset your password.';
    $('#resetStatus').style.color = '#a33';

  }finally{

    $('#resetPasswordBtn').disabled = false;
  }
}
$('#signInBtn').onclick = signIn;
$('#createAccountBtn').onclick = createAccount;
$('#forgotPasswordBtn').onclick = forgotPassword;
$('#resetPasswordBtn').onclick = resetPassword;

$('#signOutBtn').onclick = async () => {

  if(!confirm('Are you sure you want to sign out?'))
    return;

  const {error} = await supabaseClient.auth.signOut();

  if(error){
    alert('Could not sign out: ' + error.message);
  }
};

$('#authPassword').addEventListener('keydown',e => {
  if(e.key === 'Enter')
    signIn();
});

document.body.classList.add('auth-locked');
showLoginScreen();
supabaseClient.auth.onAuthStateChange((event,session) => {

  if(event === 'PASSWORD_RECOVERY'){

    document.body.classList.remove('auth-locked');

    document.querySelectorAll('.screen')
      .forEach(x => x.classList.remove('active'));

    $('#resetPassword').classList.add('active');

    return;
  }

  // Don't let the recovery session immediately switch
  // the user into the normal BookShelf app.
  if($('#resetPassword')?.classList.contains('active'))
    return;

  if(session)
    showAppAfterLogin();

  else if(event === 'SIGNED_OUT')
    showLoginScreen();
});
supabaseClient.auth.getSession().then(({data,error}) => {

  if(error){
    showAuthStatus(error.message,true);
    return;
  }

  if(data.session)
    showAppAfterLogin();
  else
    showLoginScreen();
});


/* =========================================================
   LIBRARY SHARING
========================================================= */

async function getCurrentUser(){

  const {data,error} =
    await supabaseClient.auth.getSession();

  if(error)
    throw error;

  return data.session?.user;
}

async function loadSharing(){

  const user = await getCurrentUser();
  if(!user) return;

  const incoming = $('#incomingInvitations');
  const shared = $('#sharedWithMe');
  const outgoing = $('#myShares');

  incoming.innerHTML = '<p>Loading...</p>';
  shared.innerHTML = '<p>Loading...</p>';
  outgoing.innerHTML = '<p>Loading...</p>';

  try{

    const {data:invitations,error:inviteError} =
      await supabaseClient
        .from('library_shares')
        .select('*')
        .eq('shared_with_id',user.id)
        .eq('status','pending');

    if(inviteError)
      throw inviteError;

    incoming.innerHTML = invitations.length
      ? invitations.map(s => `
          <div class="settingsCard">
            <div>
              <b>${esc(s.owner_email || 'BookShelf user')}</b>
              <p>Invited you to view their library.</p>
              <button class="primary" onclick="acceptLibraryInvite('${s.id}')">
                Accept Invitation
              </button>
            </div>
          </div>
        `).join('')
      : '<p>No pending invitations.</p>';

    const {data:accepted,error:acceptedError} =
      await supabaseClient
        .from('library_shares')
        .select('*')
        .eq('shared_with_id',user.id)
        .eq('status','accepted');

    if(acceptedError)
      throw acceptedError;

    shared.innerHTML = accepted.length
      ? accepted.map(s => `
          <div class="settingsCard">
            <div>
              <b>${esc(s.owner_email || 'BookShelf user')}</b>
              <p>Shared library</p>
              <button class="primary" onclick="viewSharedLibrary('${s.owner_id}')">
                View Library
              </button>
            </div>
          </div>
        `).join('')
      : '<p>No libraries are currently shared with you.</p>';

    const {data:outgoingShares,error:outgoingError} =
      await supabaseClient
        .from('library_shares')
        .select('*')
        .eq('owner_id',user.id);

    if(outgoingError)
      throw outgoingError;

    outgoing.innerHTML = outgoingShares.length
      ? outgoingShares.map(s => `
          <div class="settingsCard">
            <div>
              <b>${esc(s.shared_with_email || 'BookShelf user')}</b>
              <p>Status: ${esc(s.status)}</p>
              <button class="settingsSignOut" onclick="revokeLibraryShare('${s.id}')">
                Revoke Access
              </button>
            </div>
          </div>
        `).join('')
      : '<p>You have not shared your library with anyone yet.</p>';

  }catch(error){

    console.error('Sharing load failed:',error);

    incoming.innerHTML = '<p>Could not load sharing information.</p>';
    shared.innerHTML='';
    outgoing.innerHTML='';
  }
}

async function sendLibraryInvite(){

  const email = $('#inviteEmail').value.trim();
  const status = $('#inviteStatus');

  if(!email){
    status.textContent = 'Enter an email address first.';
    return;
  }

  status.textContent = 'Sending invitation...';

  try{

    const {error} =
      await supabaseClient.rpc(
        'invite_library_user',
        {invitee_email:email}
      );

    if(error)
      throw error;

    status.textContent = 'Invitation sent successfully!';
    $('#inviteEmail').value='';

    await loadSharing();

  }catch(error){

    console.error('Invitation failed:',error);

    status.textContent =
      error.message || 'Could not send invitation.';
  }
}

async function acceptLibraryInvite(shareId){

  try{

    const {error} =
      await supabaseClient.rpc(
        'accept_library_invitation',
        {share_id:shareId}
      );

    if(error)
      throw error;

    alert('Invitation accepted!');
    await loadSharing();

  }catch(error){

    console.error('Accept invitation failed:',error);

    alert(
      error.message || 'Could not accept invitation.'
    );
  }
}

async function revokeLibraryShare(shareId){

  if(!confirm("Revoke this person's access to your library?"))
    return;

  try{

    const {error} =
      await supabaseClient
        .from('library_shares')
        .delete()
        .eq('id',shareId);

    if(error)
      throw error;

    alert('Library access revoked.');
    await loadSharing();

  }catch(error){

      console.error('Revoke sharing failed:',error);

    alert(
      error.message || 'Could not revoke access.'
    );
  }
}

async function viewSharedLibrary(ownerId){

  const container = $('#sharedWithMe');
  container.innerHTML = '<p>Loading shared books...</p>';

  try{

    const {data:sharedBooks,error} =
      await supabaseClient
        .from('books')
        .select('*')
        .eq('user_id',ownerId);

    if(error)
      throw error;

    const sharedBookRows = sharedBooks || [];

    container.innerHTML = `
      <button class="secondary" onclick="loadSharing()">
        ‹ Back to Shared Libraries
      </button>

      <input
        id="sharedLibrarySearch"
        type="search"
        placeholder="Search title, author, or ISBN..."
        style="width:100%;padding:12px;margin:15px 0;border-radius:8px;box-sizing:border-box;"
      >

      <div id="sharedBookResults" class="bookgrid"></div>
    `;

    const searchInput = $('#sharedLibrarySearch');
    const resultsContainer = $('#sharedBookResults');

    function renderSharedBooks(searchTerm=''){

      const term = searchTerm.toLowerCase().trim();

      const filteredBooks = sharedBookRows.filter(book =>
        String(book.title || '').toLowerCase().includes(term) ||
        String(book.author || '').toLowerCase().includes(term) ||
        String(book.isbn || '').toLowerCase().includes(term)
      );

      if(!filteredBooks.length){
        resultsContainer.innerHTML =
          term
            ? '<p>No matching books found.</p>'
            : '<p>This library is currently empty.</p>';
        return;
      }

      resultsContainer.innerHTML = filteredBooks.map(book => `
        <article class="book">
          ${
            book.cover
              ? `<img class="cover" src="${esc(book.cover)}" alt="${esc(book.title)} cover">`
              : `<div class="cover noCover">No cover image</div>`
          }
          <div class="bookInfo">
            <div class="bookTitle">${esc(book.title)}</div>
            <div class="author">${esc(book.author || 'Unknown author')}</div>
            <span class="badge">${esc(book.status || 'Owned')}</span>
          </div>
        </article>
      `).join('');
    }

    searchInput.addEventListener('input',() =>
      renderSharedBooks(searchInput.value)
    );

    renderSharedBooks();

  }catch(error){

    console.error('Shared library load failed:',error);

    container.innerHTML =
      '<p>Could not load this shared library. Access may have been revoked.</p>';
  }
}



/* =========================================================
   FAMILY LIBRARY
========================================================= */

let currentFamilyId = null;
let currentFamilyRole = null;
let familyBookRows = [];
let familyBookUserId = null;
let detailsReturnScreen = 'library';
let detailsReturnScrollState = null;

async function openFamilyBook(cloudId){
  const row = familyBookRows.find(item => item.id === cloudId);
  if(!row) return;
  let book = books.find(item => item.cloudId === cloudId);
  if(!book){
    book = {id:'family_'+row.id,cloudId:row.id,remoteLocalId:row.local_id || row.id,ownerId:row.user_id,isSharedCopy:true,isbn:row.isbn || '',title:row.title || 'Untitled',author:row.author || '',cover:row.cover || '',spineImage:row.spine_image || '',publisher:row.publisher || '',year:row.year || '',description:row.description || '',status:row.status || 'Owned',added:row.added || Date.now(),store:row.store || '',price:row.price || '',notes:row.notes || '',familyId:row.family_id,personalVisible:false};
    books.push(book);
  }
  showDetails(book.id);
}

function renderFamilyBooks(){

  const query = ($('#familySearch')?.value || '').trim().toLowerCase();

  const matches = familyBookRows.filter(book =>
    [book.title,book.author,book.isbn]
      .some(value => String(value || '').toLowerCase().includes(query))
  );

  $('#familyBooks').innerHTML = matches.length
    ? matches.map(book => `
        <article class="book"
          onclick="openFamilyBook('${esc(book.id)}')">
          ${book.cover
            ? `<img class="cover" src="${esc(book.cover)}" alt="${esc(book.title)} cover">`
            : '<div class="cover noCover">No cover</div>'}
          <div class="bookInfo">
            <div class="bookTitle">${esc(book.title || 'Untitled')}</div>
            <div class="author">${esc(book.author || 'Unknown author')}</div>
            <span class="badge">${esc(book.status || 'Owned')}</span>
            <small>Shared book · tap to edit</small>
          </div>
        </article>
      `).join('')
    : familyBookRows.length
      ? '<div class="empty">No family books match your search.</div>'
      : '<div class="empty"><b>No family books yet</b>Books shared with your family will appear here.</div>';
}

async function loadFamily(){

  const status = $('#familyStatus');
  const setup = $('#familySetup');
  const workspace = $('#familyWorkspace');

  status.textContent = 'Loading Family Library...';
  setup.classList.add('hidden');
  workspace.classList.add('hidden');

  try{
    const {data:sessionData,error:sessionError} =
      await supabaseClient.auth.getSession();
    if(sessionError) throw sessionError;

    const user = sessionData.session?.user;
    if(!user) throw new Error('Please sign in again.');

    const {data:members,error:memberError} =
      await supabaseClient
        .from('family_members')
        .select('family_id,role')
        .eq('user_id',user.id);

    if(memberError) throw memberError;

    const {data:invitations,error:inviteError} =
      await supabaseClient
        .from('family_invitations')
        .select('*')
        .eq('status','pending')
        .order('created_at',{ascending:false});

    if(inviteError) throw inviteError;

    const incoming = (invitations || []).filter(inv =>
      String(inv.invited_email || '').toLowerCase() ===
      String(user.email || '').toLowerCase()
    );

    const incomingBox = $('#familyIncoming');
    incomingBox.innerHTML = incoming.length
      ? incoming.map(inv => `
          <div class="settingsCard" style="display:block;margin-bottom:10px;">
            <b>Family invitation</b>
            <p>You've been invited to join a Family Library.</p>
            <button class="primary small"
              onclick="acceptFamilyInvitation('${inv.id}')">
              Accept Invitation
            </button>
          </div>
        `).join('')
      : '<p>No pending invitations.</p>';

    if(!members || !members.length){
      currentFamilyId = null;
      currentFamilyRole = null;
      setup.classList.remove('hidden');
      status.textContent = incoming.length
        ? 'Accept an invitation above, or create your own family.'
        : 'You are not currently part of a Family Library.';
      if(shelfCandidates.length) renderShelfResults();
      return;
    }

    currentFamilyId = members[0].family_id;
    currentFamilyRole = members[0].role;

    const {data:family,error:familyError} =
      await supabaseClient
        .from('families')
        .select('id,name')
        .eq('id',currentFamilyId)
        .single();

    if(familyError) throw familyError;

    const {data:familyMembers,error:familyMembersError} =
      await supabaseClient
        .from('family_members')
        .select('user_id,role,joined_at')
        .eq('family_id',currentFamilyId);

    if(familyMembersError) throw familyMembersError;

    const {data:familyBooks,error:booksError} =
      await supabaseClient
        .from('books')
        .select('*')
        .eq('family_id',currentFamilyId)
        .order('title');

    if(booksError) throw booksError;

    $('#familyName').textContent = family.name;
    $('#familyMemberCount').textContent =
      (familyMembers || []).length + ' member' +
      ((familyMembers || []).length === 1 ? '' : 's');

    $('#familyMembers').innerHTML =
      (familyMembers || []).map(member => `
        <div class="settingsCard" style="margin-bottom:8px;">
          <div>
            <b>${member.user_id === user.id ? 'You' : 'Family member'}</b>
            <p>${member.role === 'admin' ? 'Administrator' : 'Member'}</p>
          </div>
        </div>
      `).join('');

    familyBookRows = familyBooks || [];
    familyBookUserId = user.id;
    $('#familyBookCount').textContent =
      familyBookRows.length + ' shared book' +
      (familyBookRows.length === 1 ? '' : 's');
    renderFamilyBooks();

    const pendingForAdmin = (invitations || []).filter(inv =>
      inv.family_id === currentFamilyId &&
      String(inv.invited_email || '').toLowerCase() !==
      String(user.email || '').toLowerCase()
    );

    $('#familySentInvitations').innerHTML =
      pendingForAdmin.length
        ? pendingForAdmin.map(inv => `
            <p>${esc(inv.invited_email)} — Invitation pending</p>
          `).join('')
        : '<p>No pending invitations.</p>';

    $('#familyAdminTools').classList.toggle(
      'hidden',
      currentFamilyRole !== 'admin'
    );

    workspace.classList.remove('hidden');
    status.textContent = '';
    if(shelfCandidates.length) renderShelfResults();

  }catch(error){
    console.error('Family Library load failed:',error);
    status.textContent =
      error.message || 'Could not load Family Library.';
  }
}

async function createFamily(){

  const name = $('#newFamilyName').value.trim();
  if(!name){
    showAppNotification('Enter a family name first.','error',3000);
    return;
  }

  const button = $('#createFamilyBtn');
  button.disabled = true;

  try{
    const {data,error} = await supabaseClient.rpc(
      'create_family',
      {p_name:name}
    );
    if(error) throw error;

    $('#newFamilyName').value = '';
    showAppNotification('Family created successfully.','success',3000);
    await loadFamily();

  }catch(error){
    console.error('Create family failed:',error);
    showAppNotification(error.message || 'Could not create family.','error',4500);
  }finally{
    button.disabled = false;
  }
}

async function inviteFamilyMember(){

  if(!currentFamilyId) return;

  const email = $('#familyInviteEmail').value.trim().toLowerCase();
  if(!email){
    showAppNotification('Enter an email address.','error',3000);
    return;
  }

  const button = $('#familyInviteBtn');
  button.disabled = true;

  try{
    const {error} = await supabaseClient.rpc(
      'invite_family_member',
      {p_family_id:currentFamilyId,p_email:email}
    );
    if(error) throw error;

    $('#familyInviteEmail').value = '';
    showAppNotification(
      'Invitation created. The invited person can accept it in BookShelf.',
      'success',
      5000
    );
    await loadFamily();

  }catch(error){
    console.error('Family invitation failed:',error);
    showAppNotification(error.message || 'Could not send invitation.','error',4500);
  }finally{
    button.disabled = false;
  }
}

async function acceptFamilyInvitation(invitationId){

  try{
    const {error} = await supabaseClient.rpc(
      'accept_family_invitation',
      {p_invitation_id:invitationId}
    );
    if(error) throw error;

    showAppNotification('You joined the Family Library.','success',3500);
    await loadFamily();

  }catch(error){
    console.error('Accept family invitation failed:',error);
    showAppNotification(error.message || 'Could not accept invitation.','error',4500);
  }
}


/* =========================================================
   EVENTS
========================================================= */

// SETTINGS NAVIGATION
$('#settingsBtn').onclick = () => nav('settings');
$('#settingsBackBtn').onclick = () => nav('home');

// LIBRARY SHARING
$('#manageSharingBtn').onclick = () => {
  nav('sharing');
  loadSharing();
};

$('#sharingBackBtn').onclick = () => nav('settings');
$('#sendInviteBtn').onclick = sendLibraryInvite;

// FAMILY LIBRARY
$('#familySettingsBtn').onclick = () => nav('family');
$('#familyBackBtn').onclick = () => nav('home');
$('#createFamilyBtn').onclick = createFamily;
$('#familyInviteBtn').onclick = inviteFamilyMember;
$('#familySearch').oninput = renderFamilyBooks;
$('#familyScanBookBtn').onclick = () => startCamera('family');
$('#familyShelfScanBtn').onclick = () => {
  if(!currentFamilyId){
    showAppNotification('Create or join a Family Library first.','error',4000);
    return;
  }
  shelfFamilyMode = true;
  shelfCandidates = [];
  $('#shelfResults').innerHTML = '';
  $('#shelfWork').classList.add('hidden');
  nav('shelf');
};

// MAIN NAV
$$('nav button').forEach(b =>
  b.onclick = () =>
    b.dataset.nav === 'scan'
      ? startCamera()
      : nav(b.dataset.nav)
);

$('#scanHome').onclick = startCamera;
$('#scanLib').onclick = startCamera;

$('#shelfHome').onclick = () => { shelfFamilyMode = false; nav('shelf'); };
$('#shelfLib').onclick = () => { shelfFamilyMode = false; nav('shelf'); };

$('#closeScan').onclick = () => {
  const returnToFamily = scanDestination === 'family';
  scanDestination = 'owned';
  nav(returnToFamily ? 'family' : 'home');
};
$('#closeShelf').onclick = () => nav(shelfFamilyMode ? 'family' : 'home');

$('#backDetails').onclick = () => {
  const savedPosition = detailsReturnScrollState;
  nav(detailsReturnScreen);
  if(savedPosition){
    requestAnimationFrame(() => {
      window.scrollTo({top:savedPosition.windowY,behavior:'instant'});
      if(savedPosition.screen) savedPosition.screen.scrollTop = savedPosition.screenTop;
      savedPosition.nested.forEach(item => {
        if(item.element.isConnected) item.element.scrollTop = item.top;
      });
    });
  }
};
$('#seeAll').onclick = () => nav('library');

$('#search').oninput = renderLibrary;

$('#lookupManual').onclick = () =>
  lookup($('#manualIsbn').value);


// SHELF
$('#chooseShelf').onclick = () => $('#shelfCamera').click();
$('#uploadShelf').onclick = () => $('#shelfFile').click();

$('#shelfCamera').onchange = e => {
  if(e.target.files[0])
    shelfProcess(e.target.files[0]);
  e.target.value='';
};

$('#shelfFile').onchange = e => {
  if(e.target.files[0])
    shelfProcess(e.target.files[0]);
  e.target.value='';
};

$$('.chip').forEach(b =>
  b.onclick = () => {

    $$('.chip').forEach(c =>
      c.classList.remove('active')
    );

    b.classList.add('active');
    currentFilter = b.dataset.filter;
    renderLibrary();
  }
);

$$('.stats button').forEach(b =>
  b.onclick = () => {
    currentFilter = b.dataset.filter;
    nav('library');
  }
);

renderAll();


/* =========================================================
   COVER MIGRATION
========================================================= */

async function recoverMissingCovers(){

  console.log('Starting Supabase cover migration...');

  const {data:sessionData} =
    await supabaseClient.auth.getSession();

  const user = sessionData.session?.user;

  if(!user){
    console.error('You must be logged in.');
    return;
  }

  const {data:allBooks,error} =
    await supabaseClient
      .from('books')
      .select('id,title,author,cover')
      .eq('user_id',user.id);

  if(error){
    console.error('Could not load books:',error);
    return;
  }

  const booksToProcess = allBooks.filter(book =>
    !book.cover ||
    book.cover.includes('openlibrary.org')
  );

  console.log('Books to migrate:',booksToProcess.length);

  let updated=0;

  for(const book of booksToProcess){

    try{

      let coverUrl = book.cover;

      if(!coverUrl){

        const searchUrl =
          'https://openlibrary.org/search.json?title=' +
          encodeURIComponent(book.title) +
          '&author=' +
          encodeURIComponent(book.author || '') +
          '&limit=5';

        const response = await fetch(searchUrl);

        if(!response.ok){
          console.log('Search failed:',book.title);
          continue;
        }

        const results = await response.json();

        const match = results.docs?.find(item => item.cover_i);

        if(!match){
          console.log('No cover found:',book.title);
          continue;
        }

        coverUrl =
          `https://covers.openlibrary.org/b/id/${match.cover_i}-L.jpg`;
      }

      const {data,error:uploadError} =
        await supabaseClient.functions.invoke(
          'import-book-cover',
          {body:{coverUrl}}
        );

      if(uploadError || !data?.success){

        console.error(
          'Image upload failed:',
          book.title,
          uploadError || data?.error
        );

        continue;
      }

      const {error:updateError} =
        await supabaseClient
          .from('books')
          .update({cover:data.cover})
          .eq('id',book.id)
          .eq('user_id',user.id);

      if(updateError){
        console.error('Database update failed:',updateError);
        continue;
      }

      updated++;

      console.log('Supabase cover saved:',book.title);

    }catch(err){

      console.error('Migration failed:',book.title,err);
    }
  }

  console.log(`Migration finished. Updated ${updated} books.`);
}

window.recoverMissingCovers = recoverMissingCovers;
