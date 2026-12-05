import { isMysqlBackend, mysqlClient, backendRequest } from '../lib/mysqlClient';
import { optimizePhotoUpload } from '../lib/imagePerformance';
import { supabase, isSupabaseConfigured, STORAGE_BUCKET } from '../lib/supabase';
import {
  FirmSettings,
  Attorney,
  PracticeArea,
  Article,
  NewsItem,
  ConsultationRequest,
  ContactMessage,
  MediaItem,
  MenuItem,
  Page,
  PageVersion,
  ActivityLog,
} from '../types';

const contentClient = (isMysqlBackend ? mysqlClient : supabase) as typeof supabase;

export interface UploadResult {
  url: string;
  storagePath: string;
  mediaItem: MediaItem;
}

export interface MediaUploadProgress {
  stage: 'preparing' | 'uploading' | 'processing' | 'complete';
  loaded: number;
  total: number;
  percent: number;
  bytesPerSecond: number;
  etaSeconds: number | null;
}

export class SupabaseService {
  private isConfigured: boolean = isMysqlBackend || isSupabaseConfigured;
  private isSchemaReady: boolean = false;
  private hasCheckedSchema: boolean = false;

  public getStatus() {
    const metaEnv = (import.meta as any).env || {};
    return {
      isConfigured: this.isConfigured,
      isSchemaReady: this.isSchemaReady,
      hasCheckedSchema: this.hasCheckedSchema,
      supabaseUrl: isMysqlBackend ? 'Hostinger MySQL' : metaEnv.VITE_SUPABASE_URL || '',
    };
  }

  // Probe whether PostgreSQL tables are present in the Supabase schema cache
  public async checkSchemaReady(): Promise<boolean> {
    if (!this.isConfigured) {
      this.isSchemaReady = false;
      this.hasCheckedSchema = true;
      return false;
    }

    // A successful probe remains valid for this browser session. Individual
    // requests still clear isSchemaReady when the backend reports a schema error.
    if (this.hasCheckedSchema && this.isSchemaReady) return true;

    try {
      const { error } = await contentClient.from('site_settings').select('id').limit(1);
      if (error) {
        if (
          error.code === 'PGRST205' ||
          error.message?.includes('schema cache') ||
          error.message?.includes('relation "public.site_settings" does not exist')
        ) {
          this.isSchemaReady = false;
          this.hasCheckedSchema = true;
          return false;
        }
        // Permission or empty check errors still mean the table exists
        if (error.code === 'PGRST116' || error.code === '42501') {
          this.isSchemaReady = true;
          this.hasCheckedSchema = true;
          return true;
        }
        this.isSchemaReady = false;
        this.hasCheckedSchema = true;
        return false;
      }

      this.isSchemaReady = true;
      this.hasCheckedSchema = true;
      return true;
    } catch {
      this.isSchemaReady = false;
      this.hasCheckedSchema = true;
      return false;
    }
  }

  // --- STORAGE: FILE UPLOAD & VALIDATION ---
  public async uploadMediaFile(
    file: File,
    options: {
      category?: 'portrait' | 'architectural' | 'branding' | 'general';
      customName?: string;
      altText?: string;
    } = {},
    onProgress?: (progress: MediaUploadProgress) => void
  ): Promise<UploadResult> {
    if (isMysqlBackend) {
      onProgress?.({stage:'preparing',loaded:0,total:file.size,percent:0,bytesPerSecond:0,etaSeconds:null});
      if (file.type.startsWith('image/')) file = await optimizePhotoUpload(file);
      const query=new URLSearchParams({filename:file.name,name:options.customName||file.name,alt:options.altText||options.customName||file.name,category:options.category||'general'});
      return await new Promise<UploadResult>((resolve,reject)=>{
        const request=new XMLHttpRequest(),started=performance.now();
        request.open('POST','/api/admin/media/upload?'+query);
        request.withCredentials=true;
        request.setRequestHeader('Content-Type','application/octet-stream');
        request.upload.onprogress=(event)=>{
          const elapsed=Math.max((performance.now()-started)/1000,0.1),total=event.lengthComputable?event.total:file.size;
          const rate=event.loaded/elapsed,remaining=Math.max(total-event.loaded,0);
          onProgress?.({stage:event.loaded>=total?'processing':'uploading',loaded:event.loaded,total,percent:Math.min(100,Math.round(event.loaded/total*100)),bytesPerSecond:rate,etaSeconds:rate>0&&remaining>0?Math.ceil(remaining/rate):null});
        };
        request.onerror=()=>reject(new Error('Upload connection failed. Check your internet connection and try again.'));
        request.onabort=()=>reject(new Error('Upload was cancelled.'));
        request.onload=()=>{
          let result:any={};try{result=JSON.parse(request.responseText||'{}');}catch{}
          if(request.status<200||request.status>=300)return reject(new Error(result.error||`Upload failed (${request.status}).`));
          onProgress?.({stage:'complete',loaded:file.size,total:file.size,percent:100,bytesPerSecond:file.size/Math.max((performance.now()-started)/1000,0.1),etaSeconds:0});
          resolve(result);
        };
        request.send(file);
      });
    }
    if (!this.isConfigured) {
      throw new Error('Supabase is not configured. Please set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.');
    }

    if (!this.isSchemaReady) {
      const ready = await this.checkSchemaReady();
      if (!ready) {
        throw new Error(
          'Supabase database tables are not yet created. Please run the SQL migration schema in your Supabase SQL Editor.'
        );
      }
    }

    // 1. Validation
    const allowedMimeTypes = [
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif',
      'image/svg+xml',
      'application/pdf',
      'video/mp4',
      'video/webm',
    ];

    if (!allowedMimeTypes.includes(file.type)) {
      throw new Error(`Invalid file type: ${file.type}. Allowed: JPG, PNG, WEBP, GIF, SVG, PDF, MP4, WEBM.`);
    }

    const maxSizeMB = file.type.startsWith('video/') ? 100 : 25;
    const maxSizeBytes = maxSizeMB * 1024 * 1024;
    if (file.size > maxSizeBytes) {
      throw new Error(`File is too large (${(file.size / (1024 * 1024)).toFixed(1)}MB). Maximum allowed is ${maxSizeMB}MB.`);
    }

    if (file.type.startsWith('image/')) file = await optimizePhotoUpload(file);

    // 2. Generate Collision-Proof Unique Storage Path
    const sanitizedName = file.name
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '-')
      .replace(/-+/g, '-');
    const timestamp = Date.now();
    const uniqueId =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID().slice(0, 8)
        : Math.random().toString(36).substring(2, 10);
    const storagePath = `uploads/${timestamp}-${uniqueId}-${sanitizedName}`;

    // 3. Upload to Supabase Storage
    const { data: uploadData, error: uploadError } = await supabase.storage
      .from(STORAGE_BUCKET)
      .upload(storagePath, file, {
        cacheControl: '31536000',
        upsert: false,
        contentType: file.type,
      });

    if (uploadError) {
      console.warn('Supabase Storage Upload Warning:', uploadError.message);
      if (/size|too large|exceed|413/i.test(uploadError.message)) {
        throw new Error('Storage rejected the file size. Check the media bucket and project file-size limits in Supabase. Videos up to 100 MB require a plan supporting files above 50 MB.');
      }
      throw new Error(`Failed to upload to Supabase Storage: ${uploadError.message}`);
    }

    // 4. Retrieve Public CDN URL
    const { data: urlData } = supabase.storage
      .from(STORAGE_BUCKET)
      .getPublicUrl(uploadData.path);

    const publicUrl = urlData.publicUrl;

    // 5. Create PostgreSQL Media Record with Clean Title
    const cleanedFallback = file.name
      .replace(/\.[^/.]+$/, '')
      .replace(/[-_]+/g, ' ')
      .trim()
      .replace(/\b\w/g, (c) => c.toUpperCase());

    const isGenericLabel =
      !options.customName ||
      options.customName.toLowerCase().includes('picture file') ||
      options.customName.endsWith('*') ||
      options.customName.toLowerCase() === 'image' ||
      options.customName.toLowerCase() === 'photo';

    const resolvedName = !isGenericLabel ? options.customName! : cleanedFallback || 'Chamber Visual Asset';

    const mediaItem: MediaItem = {
      id: `med-${timestamp}`,
      name: resolvedName,
      url: publicUrl,
      fileType: file.type.startsWith('video/') ? 'video' : file.type.startsWith('image/') ? 'image' : 'document',
      format: file.name.split('.').pop()?.toUpperCase() || 'FILE',
      sizeBytes: file.size,
      size: `${(file.size / 1024).toFixed(0)} KB`,
      category: options.category || 'general',
      altText: options.altText || resolvedName,
      createdAt: new Date().toISOString(),
      uploadedAt: new Date().toISOString(),
    };

    const { error: dbError } = await contentClient.from('media').insert({
      id: mediaItem.id,
      name: mediaItem.name,
      filename: file.name,
      original_name: file.name,
      storage_path: uploadData.path,
      url: mediaItem.url,
      file_type: mediaItem.fileType,
      format: mediaItem.format,
      size_bytes: mediaItem.sizeBytes,
      size: mediaItem.size,
      category: mediaItem.category,
      alt_text: mediaItem.altText,
      created_at: mediaItem.createdAt,
      updated_at: mediaItem.uploadedAt,
    });

    if (dbError) {
      console.warn('Supabase Media Table Insert Warning:', dbError.message);
      await supabase.storage.from(STORAGE_BUCKET).remove([uploadData.path]);
      throw new Error(`Failed to record media in database: ${dbError.message}`);
    }

    return {
      url: publicUrl,
      storagePath: uploadData.path,
      mediaItem,
    };
  }

  // --- STORAGE: DELETE MEDIA ---
  public async deleteMedia(id: string, storagePath?: string): Promise<boolean> {
    if (isMysqlBackend) { await backendRequest('/api/admin/media/'+encodeURIComponent(id)+'/delete',{}); return true; }
    if (!this.isConfigured || !this.isSchemaReady) return false;

    const { data: existing, error: lookupError } = await contentClient.from('media').select('storage_path').eq('id', id).maybeSingle();
    if (lookupError) throw new Error(lookupError.message);
    if (!existing) return true;
    const path = storagePath || existing.storage_path;
    if (path) {
      const { error } = await supabase.storage.from(STORAGE_BUCKET).remove([path]);
      if (error) throw new Error(error.message);
    }
    const { data, error } = await contentClient.from('media').delete().eq('id', id).select('id');
    if (error) throw new Error(error.message);
    if (!data?.length) throw new Error('Supabase did not allow this media deletion. Check delete permissions.');
    return true;
  }

  // --- STORAGE: SAVE / UPDATE MEDIA ITEM METADATA ---
  public async saveMedia(item: MediaItem): Promise<boolean> {
    if (isMysqlBackend) { await backendRequest('/api/admin/media/'+encodeURIComponent(item.id)+'/update',{name:item.name,altText:item.altText||item.name,category:item.category||'general'});return true; }
    if (!this.isConfigured || !this.isSchemaReady) return false;
    try {
      const { error } = await contentClient.from('media').upsert({
        id: item.id,
        name: item.name,
        url: item.url,
        file_type: item.fileType || 'image',
        format: item.format || 'JPG',
        size_bytes: item.sizeBytes || 0,
        size: item.size || 'optimized',
        category: item.category || 'general',
        alt_text: item.altText || item.name,
        updated_at: new Date().toISOString(),
      });

      if (error) {
        if (error.code === 'PGRST205') this.isSchemaReady = false;
        console.warn('Supabase saveMedia warning:', error.message);
        return false;
      }
      return true;
    } catch (e) {
      console.warn('Error saving media to Supabase:', e);
      return false;
    }
  }

  // --- FETCH QUERIES (SINGLE SOURCE OF TRUTH) ---
  public async getMedia(): Promise<MediaItem[] | null> {
    if (!this.isConfigured || !this.isSchemaReady) return null;
    const { data, error } = await contentClient
      .from('media')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return null;
    }

    return (data || []).map((row) => ({
      id: row.id,
      name: row.name,
      url: row.url,
      fileType: row.file_type || 'image',
      format: row.format || 'JPG',
      sizeBytes: Number(row.size_bytes || 0),
      size: row.size || 'optimized',
      category: row.category || 'general',
      altText: row.alt_text || row.name,
      createdAt: row.created_at,
      uploadedAt: row.updated_at || row.created_at,
    }));
  }

  public async getSettings(): Promise<FirmSettings | null> {
    if (!this.isConfigured || !this.isSchemaReady) return null;
    const { data, error } = await contentClient
      .from('site_settings')
      .select('settings')
      .eq('id', 'firm_settings')
      .maybeSingle();

    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return null;
    }
    return data?.settings || null;
  }

  public async saveSettings(settings: FirmSettings): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('site_settings').upsert({
      id: 'firm_settings',
      settings,
      updated_at: new Date().toISOString(),
    });
    if (error) {
      if (error.code === 'PGRST205') {
        this.isSchemaReady = false;
        return false;
      }
      console.warn('Supabase saveSettings warning:', error.message);
      return false;
    }
    return true;
  }

  public async getPages(): Promise<Page[] | null> {
    if (!this.isConfigured || !this.isSchemaReady) return null;
    const { data, error } = await contentClient
      .from('pages')
      .select('*')
      .order('order_index', { ascending: true });

    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return null;
    }

    return (data || []).map((row) => ({
      id: row.id,
      slug: row.slug,
      title: row.title,
      isPublished: row.is_published,
      seoTitle: row.meta_title,
      seoDescription: row.meta_description,
      sections: row.sections || [],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  public async savePage(page: Page): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('pages').upsert({
      id: page.id,
      slug: page.slug,
      title: page.title,
      is_published: page.isPublished,
      meta_title: page.seoTitle || page.seo?.metaTitle,
      meta_description: page.seoDescription || page.seo?.metaDescription,
      sections: page.sections,
      updated_at: new Date().toISOString(),
    });
    if (error) {
      if (error.code === 'PGRST205') {
        this.isSchemaReady = false;
        return false;
      }
      console.warn('Supabase savePage warning:', error.message);
      return false;
    }
    return true;
  }

  public async deletePage(id: string): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('pages').delete().eq('id', id);
    return !error;
  }

  public async getPageVersions(): Promise<PageVersion[] | null> {
    if (!this.isConfigured || !this.isSchemaReady) return null;
    const { data, error } = await contentClient.from('page_versions').select('*').order('created_at', { ascending: false });
    if (error) return null;
    return (data || []).map((row) => ({
      id: row.id,
      pageId: row.page_id,
      versionNumber: row.version,
      modifiedBy: row.created_by || 'Administrator',
      timestamp: row.created_at,
      changeSummary: row.note || 'Page updated',
      sectionsSnapshot: row.snapshot || [],
    }));
  }

  public async savePageVersion(version: PageVersion): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('page_versions').upsert({
      id: version.id,
      page_id: version.pageId,
      version: version.versionNumber,
      snapshot: version.sectionsSnapshot,
      note: version.changeSummary,
      created_by: version.modifiedBy,
      created_at: version.timestamp,
    });
    return !error;
  }

  public async getActivityLogs(): Promise<ActivityLog[] | null> {
    if (!this.isConfigured || !this.isSchemaReady) return null;
    const { data, error } = await contentClient.from('activity_logs').select('*').order('timestamp', { ascending: false }).limit(500);
    if (error) return null;
    return (data || []).map((row) => ({ id: row.id, userId: row.user_id || '', userName: row.user_name || 'Administrator', userRole: row.user_role || 'ADMINISTRATOR', action: row.action, module: row.module, recordId: row.record_id, details: row.details, timestamp: row.timestamp }));
  }

  public async saveActivityLog(log: ActivityLog): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('activity_logs').insert({ id: log.id, user_id: log.userId, user_name: log.userName, user_role: log.userRole, action: log.action, module: log.module, record_id: log.recordId ?? null, details: log.details ?? null, timestamp: log.timestamp });
    return !error;
  }

  public async getAttorneys(): Promise<Attorney[] | null> {
    if (!this.isConfigured || !this.isSchemaReady) return null;
    const { data, error } = await contentClient
      .from('attorneys')
      .select('*')
      .order('order_index', { ascending: true });

    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return null;
    }

    return (data || []).map((row) => ({
      id: row.id,
      slug: row.slug,
      fullName: row.full_name,
      professionalTitle: row.professional_title,
      cardOverlayTitle: row.card_overlay_title ?? row.cardOverlayTitle,
      portraitUrl: row.portrait_url || '',
      homeCardImageUrl: row.home_card_image_url || row.homeCardImageUrl,
      homeModalImageUrl: row.home_modal_image_url || row.homeModalImageUrl,
      partnerPageImageUrl: row.partner_page_image_url || row.partnerPageImageUrl,
      primarySpecialization: row.primary_specialization || '',
      biography: row.biography || '',
      email: row.email,
      directPhone: row.direct_phone,
      linkedinUrl: row.linkedin_url,
      isPartner: row.is_partner,
      isFeatured: row.is_featured,
      isPublished: row.is_published,
      order: row.order_index,
      practiceAreaIds: row.practice_area_ids || [],
      education: row.education || [],
      barAdmissions: row.bar_admissions || [],
      professionalExperience: row.professional_experience || [],
      memberships: row.memberships || [],
      awards: row.awards || [],
      selectedPublications: row.selected_publications || [],
    }));
  }

  public async saveAttorney(attorney: Attorney): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;

    const basePayload: Record<string, any> = {
      id: attorney.id,
      slug: attorney.slug,
      full_name: attorney.fullName,
      professional_title: attorney.professionalTitle,
      card_overlay_title: attorney.cardOverlayTitle ?? null,
      portrait_url: attorney.portraitUrl,
      primary_specialization: attorney.primarySpecialization,
      biography: attorney.biography,
      email: attorney.email,
      direct_phone: attorney.directPhone,
      linkedin_url: attorney.linkedinUrl,
      is_partner: attorney.isPartner ?? true,
      is_featured: attorney.isFeatured ?? true,
      is_published: attorney.isPublished ?? true,
      order_index: attorney.order ?? 0,
      practice_area_ids: attorney.practiceAreaIds || [],
      education: attorney.education || [],
      bar_admissions: attorney.barAdmissions || [],
      professional_experience: attorney.professionalExperience || [],
      memberships: attorney.memberships || [],
      awards: attorney.awards || [],
      selected_publications: attorney.selectedPublications || [],
      updated_at: new Date().toISOString(),
    };

    // Try saving with separate placement columns first
    const fullPayload = {
      ...basePayload,
      home_card_image_url: attorney.homeCardImageUrl || null,
      home_modal_image_url: attorney.homeModalImageUrl || null,
      partner_page_image_url: attorney.partnerPageImageUrl || null,
    };

    const { error } = await contentClient.from('attorneys').upsert(fullPayload);
    if (error && (error.code === 'PGRST204' || error.code === '42703')) {
      throw new Error('Partner image columns are missing in Supabase. Run supabase/migrations/20260927_partner_image_placements.sql, then save again.');
    }

    if (error) {
      if (error.code === 'PGRST205') {
        this.isSchemaReady = false;
        return false;
      }
      console.warn('Supabase saveAttorney warning:', error.message);
      return false;
    }
    return true;
  }

  public async deleteAttorney(id: string): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('attorneys').delete().eq('id', id);
    return !error;
  }

  public async getPracticeAreas(): Promise<PracticeArea[] | null> {
    if (!this.isConfigured || !this.isSchemaReady) return null;
    const { data, error } = await contentClient
      .from('practice_areas')
      .select('*')
      .order('order_index', { ascending: true });

    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return null;
    }

    return (data || []).map((row) => ({
      id: row.id,
      slug: row.slug,
      title: row.title,
      iconName: row.icon_name,
      shortDescription: row.short_description || '',
      fullDescription: row.full_description,
      keyServices: row.key_capabilities || [],
      status: (row.is_published ? 'published' : 'draft') as any,
      order: row.order_index || 0,
    }));
  }

  public async savePracticeArea(area: PracticeArea): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('practice_areas').upsert({
      id: area.id,
      slug: area.slug,
      title: area.title,
      icon_name: area.iconName,
      short_description: area.shortDescription,
      full_description: area.fullDescription,
      key_capabilities: area.keyServices || [],
      is_published: area.status === 'published',
      order_index: area.order ?? 0,
      updated_at: new Date().toISOString(),
    });
    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return false;
    }
    return true;
  }

  public async deletePracticeArea(id: string): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('practice_areas').delete().eq('id', id);
    return !error;
  }

  public async getArticles(): Promise<Article[] | null> {
    if (!this.isConfigured || !this.isSchemaReady) return null;
    const { data, error } = await contentClient
      .from('articles')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return null;
    }
    return (data || []).map((row) => ({
      id: row.id,
      slug: row.slug,
      title: row.title,
      excerpt: row.excerpt || '',
      content: row.content || '',
      readTime: row.reading_time || '5 min read',
      category: row.category || 'Legal Insights',
      publishedAt: row.published_at || row.created_at,
      authorName: row.author?.name,
      authorId: row.author?.id,
      status: row.status || 'published',
      featuredImage: row.featured_image,
      relatedPracticeAreaId: row.practice_area_id,
      tags: [],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  public async saveArticle(art: Article): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('articles').upsert({
      id: art.id,
      slug: art.slug,
      title: art.title,
      excerpt: art.excerpt,
      content: art.content,
      reading_time: art.readTime,
      category: art.category,
      published_at: art.publishedAt,
      author: { id: art.authorId, name: art.authorName },
      status: art.status,
      featured_image: art.featuredImage,
      practice_area_id: art.relatedPracticeAreaId,
      updated_at: new Date().toISOString(),
    });
    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return false;
    }
    return true;
  }

  public async deleteArticle(id: string): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('articles').delete().eq('id', id);
    return !error;
  }

  public async getNews(): Promise<NewsItem[] | null> {
    if (!this.isConfigured || !this.isSchemaReady) return null;
    const { data, error } = await contentClient
      .from('news')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return null;
    }
    return (data || []).map((row) => ({
      id: row.id,
      slug: row.slug,
      title: row.title,
      excerpt: row.excerpt || '',
      content: row.content || '',
      date: row.date,
      category: row.category || 'announcement',
      status: row.status || 'published',
      featuredImage: row.featured_image,
    }));
  }

  public async saveNews(news: NewsItem): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('news').upsert({
      id: news.id,
      slug: news.slug,
      title: news.title,
      excerpt: news.excerpt,
      content: news.content,
      date: news.date,
      category: news.category,
      status: news.status,
      featured_image: news.featuredImage,
      updated_at: new Date().toISOString(),
    });
    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return false;
    }
    return true;
  }

  public async deleteNews(id: string): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('news').delete().eq('id', id);
    return !error;
  }

  public async getNavigation(): Promise<MenuItem[] | null> {
    if (!this.isConfigured || !this.isSchemaReady) return null;
    const { data, error } = await contentClient
      .from('navigation')
      .select('*')
      .order('order_index', { ascending: true });

    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return null;
    }
    return (data || []).map((row) => ({
      id: row.id,
      label: row.label,
      path: row.path,
      isVisible: row.is_visible,
      order: row.order_index,
      children: row.children || [],
    }));
  }

  public async saveNavigation(items: MenuItem[]): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    try {
      if (isMysqlBackend) {
        await backendRequest('/api/admin/navigation', {operation:'replace',rows:items.map((it,idx)=>({id:it.id,label:it.label,path:it.path,is_visible:it.isVisible,order_index:idx+1,children:it.children||[],updated_at:new Date().toISOString()}))});
        return true;
      }
      await contentClient.from('navigation').delete().neq('id', '___dummy___');
      const { error } = await contentClient.from('navigation').insert(
        items.map((it, idx) => ({
          id: it.id,
          label: it.label,
          path: it.path,
          is_visible: it.isVisible,
          order_index: idx + 1,
          children: it.children || [],
          updated_at: new Date().toISOString(),
        }))
      );
      if (error) {
        if (error.code === 'PGRST205') this.isSchemaReady = false;
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  public async getConsultations(): Promise<ConsultationRequest[] | null> {
    if (!this.isConfigured || !this.isSchemaReady) return null;
    const { data, error } = await contentClient
      .from('consultation_requests')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return null;
    }
    return (data || []).map((row) => ({
      id: row.id,
      referenceNumber: row.reference_number,
      fullName: row.full_name,
      emailAddress: row.email_address,
      contactNumber: row.contact_number,
      company: row.company_name,
      preferredConsultationType: row.preferred_consultation_type,
      practiceAreaId: row.practice_area_id,
      preferredDate: row.preferred_date,
      preferredTime: row.preferred_time,
      briefConcern: row.brief_concern,
      privacyConsent: row.privacy_consent,
      status: row.status,
      internalNotes: row.internal_notes,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  public async saveConsultation(req: ConsultationRequest): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('consultation_requests').upsert({
      id: req.id,
      reference_number: req.referenceNumber,
      full_name: req.fullName,
      email_address: req.emailAddress || req.email,
      contact_number: req.contactNumber || req.phone,
      company_name: req.company ?? null,
      preferred_consultation_type: req.preferredConsultationType || 'online',
      practice_area_id: req.practiceAreaId ?? null,
      preferred_date: req.preferredDate ?? null,
      preferred_time: req.preferredTime ?? null,
      brief_concern: req.briefConcern || req.caseSummary || 'General Legal Consultation',
      privacy_consent: req.privacyConsent ?? true,
      status: req.status,
      internal_notes: req.internalNotes ?? null,
      updated_at: new Date().toISOString(),
    });
    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return false;
    }
    return !error;
  }

  public async getContactMessages(): Promise<ContactMessage[] | null> {
    if (!this.isConfigured || !this.isSchemaReady) return null;
    const { data, error } = await contentClient
      .from('contact_messages')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return null;
    }
    return (data || []).map((row) => ({
      id: row.id,
      fullName: row.full_name,
      email: row.email,
      phone: row.phone,
      subject: row.subject,
      message: row.message,
      status: row.status,
      internalNotes: row.notes,
      createdAt: row.created_at,
    }));
  }

  public async saveContactMessage(msg: ContactMessage): Promise<boolean> {
    if (!this.isConfigured || !this.isSchemaReady) return false;
    const { error } = await contentClient.from('contact_messages').upsert({
      id: msg.id,
      full_name: msg.fullName,
      email: msg.email || msg.emailAddress,
      phone: msg.phone || msg.contactNumber || null,
      subject: msg.subject,
      message: msg.message,
      status: msg.status,
      notes: msg.internalNotes ?? null,
      updated_at: new Date().toISOString(),
    });
    if (error) {
      if (error.code === 'PGRST205') this.isSchemaReady = false;
      return false;
    }
    return !error;
  }

  // --- AUTOMATIC INITIAL DATA MIGRATION ---
  public async migrateInitialData(seed: {
    settings: FirmSettings;
    pages: Page[];
    attorneys: Attorney[];
    practiceAreas: PracticeArea[];
    articles: Article[];
    news: NewsItem[];
    media: MediaItem[];
    navigation: MenuItem[];
    consultations: ConsultationRequest[];
    messages: ContactMessage[];
  }): Promise<{ migrated: boolean; message: string }> {
    if (!this.isConfigured) {
      return { migrated: false, message: 'Supabase credentials not configured yet.' };
    }

    const ready = await this.checkSchemaReady();
    if (!ready) {
      return {
        migrated: false,
        message: 'PostgreSQL database tables not yet created in Supabase schema.',
      };
    }

    try {
      if (isMysqlBackend) return {migrated:false,message:'Use the reviewed MySQL seed migration.'};
      const { data: existingPages, error } = await contentClient.from('pages').select('id').limit(1);
      if (error) {
        if (error.code === 'PGRST205') {
          this.isSchemaReady = false;
          return { migrated: false, message: 'Tables missing in schema cache.' };
        }
        return { migrated: false, message: error.message };
      }

      if (existingPages && existingPages.length > 0) {
        return { migrated: false, message: 'Supabase database already populated.' };
      }

      // Populate tables cleanly
      await this.saveSettings(seed.settings);

      for (const p of seed.pages) {
        await this.savePage(p);
      }

      for (const a of seed.attorneys) {
        await this.saveAttorney(a);
      }

      for (const pa of seed.practiceAreas) {
        await this.savePracticeArea(pa);
      }

      for (const art of seed.articles) {
        await this.saveArticle(art);
      }

      for (const n of seed.news) {
        await this.saveNews(n);
      }

      await this.saveNavigation(seed.navigation);

      for (const m of seed.media) {
        await contentClient.from('media').upsert({
          id: m.id,
          name: m.name,
          url: m.url,
          file_type: m.fileType || 'image',
          format: m.format,
          size_bytes: m.sizeBytes || 10240,
          size: m.size,
          category: m.category,
          alt_text: m.altText,
          created_at: m.createdAt,
          updated_at: m.uploadedAt || m.createdAt,
        });
      }

      return { migrated: true, message: 'Successfully migrated initial data to Supabase.' };
    } catch (e: any) {
      return { migrated: false, message: e?.message || 'Migration failed' };
    }
  }

  // --- REALTIME SUBSCRIPTIONS ---
  public subscribeToRealtimeChanges(onUpdate: (table: string) => void): () => void {
    if (isMysqlBackend || !this.isConfigured || !this.isSchemaReady) return () => {};

    try {
      const channel = supabase
        .channel('schema-db-changes')
        .on(
          'postgres_changes',
          { event: '*', schema: 'public' },
          (payload) => {
            onUpdate(payload.table);
          }
        )
        .subscribe();

      return () => {
        supabase.removeChannel(channel);
      };
    } catch {
      return () => {};
    }
  }
}

export const supabaseService = new SupabaseService();
