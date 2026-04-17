import asyncio
from fastapi import FastAPI, BackgroundTasks, HTTPException
from fastapi.responses import StreamingResponse
from fastapi.middleware.cors import CORSMiddleware
import wikipediaapi
from langchain_community.vectorstores import FAISS
from langchain_community.embeddings import OllamaEmbeddings
from langchain_text_splitters import RecursiveCharacterTextSplitter
import ollama

app = FastAPI()

# Allow React to talk to FastAPI
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"], # We'll lock this down later
    allow_methods=["*"],
    allow_headers=["*"],
)

# THE RAM DATABASE: This dictionary holds our ephemeral FAISS vector stores
active_sessions = {}

# CONVERSATION MEMORY: Stores per-location chat history as [{role, content}, ...]
chat_histories = {}

# Initialize the embedding model (Make sure 'ollama pull nomic-embed-text' is done!)
embeddings = OllamaEmbeddings(model="nomic-embed-text")

# Initialize Wikipedia API (Requires a custom user agent now)
wiki_wiki = wikipediaapi.Wikipedia(
    user_agent='LocalLegendMapper/1.0 (your_email@example.com)',
    language='en'
)


# --- THE DATA HEIST (Background Task) ---
def build_ephemeral_rag(location: str):
    """Silently fetches Wikipedia, chunks it, and stores it in RAM."""
    print(f"[BACKGROUND] Starting data collection for {location}...")
    
    # 1. Fetch Wikipedia Page - Try multiple search strategies
    search_queries = [
        f"{location} district",
        f"{location}",
        f"{location} India",
    ]
    
    page = None
    for query in search_queries:
        print(f"[BACKGROUND] Trying: '{query}'")
        page = wiki_wiki.page(query)
        if page.exists():
            print(f"[BACKGROUND] Found: '{query}'")
            break
    
    if not page or not page.exists():
        print(f"[BACKGROUND] Could not find Wikipedia page for {location}")
        return

    # 2. Chunk the text
    with open(f"./debug_wiki_files/{location}_wiki.txt", "w") as f:
        f.write(page.text)
        f.write("\n\n--\n\n")
        print(f"[BACKGROUND] Chunking text for {location}...")
        text_splitter = RecursiveCharacterTextSplitter(chunk_size=1000, chunk_overlap=200)
        chunks = text_splitter.split_text(page.text)
        f.write("-".join(chunks))
        f.write(f"\n\n--\n\n")
        f.write(f"\n\n--\n\n")
        f.write(f"number of chunks: {len(chunks)}")
        
        
        # 3. Embed and store in FAISS (This happens in RAM!)
        print(f"[BACKGROUND] Embedding {len(chunks)} chunks...")
        vector_store = FAISS.from_texts(chunks, embeddings)
        
        # 4. Save to our session dictionary
        active_sessions[location] = vector_store
        print(f"[BACKGROUND] RAG Database for {location} is locked and loaded!")


# --- ENDPOINT 1: The Distraction (Streaming Intro) ---
@app.get("/intro/{location}")
async def get_intro(location: str, background_tasks: BackgroundTasks):
    """Streams an intro while triggering the background RAG build."""
    
    # Fire off the data heist in the background!
    background_tasks.add_task(build_ephemeral_rag, location)

    # Generator function to stream Ollama tokens to the frontend
    def stream_response():
        prompt = f"""Provide a concise, factual 2-paragraph overview of {location}, India. \
Cover its geography, historical significance, and what it is known for. \
Write in a neutral, encyclopedic tone — no promotional language, no exclamation marks. \
Do not mention that you are an AI."""
        
        response = ollama.chat(
            model='llama3.2:3b', # Make sure 'ollama pull llama3.2' is done
            messages=[{'role': 'user', 'content': prompt}],
            stream=True
        )
        for chunk in response:
            # Yield each word as it generates
            yield chunk['message']['content']

    return StreamingResponse(stream_response(), media_type="text/event-stream")


# --- ENDPOINT 2: The Chat (RAG Retrieval) ---
from pydantic import BaseModel
class ChatRequest(BaseModel):
    location: str
    question: str
    context: list = []  # Conversation history from frontend

@app.post("/ask")
async def ask_question(request: ChatRequest):
    """Uses the ephemeral FAISS database to answer specific questions."""
    
    if request.location not in active_sessions:
        # If they ask before the background task finishes, or if Wiki failed
        return {"answer": "I'm still searching the local archives, give me a few more seconds!"}

    vector_store = active_sessions[request.location]
    
    # 1. Search the RAM database for the most relevant chunks
    docs = vector_store.similarity_search(request.question, k=50)
    context = "\n\n".join([doc.page_content for doc in docs])

    # 2. Use the conversation history from frontend (with intro), or fall back to backend storage
    if request.context:
        # Frontend sends full context including the user's question
        # Use it as-is for conversation history
        history = request.context
        # Since context already includes the question, don't add it again
        history_with_question = history
    else:
        # Fall back to backend stored history and add the current question
        history = chat_histories.get(request.location, [])
        history_with_question = history + [{"role": "user", "content": request.question}]

    system_message = {
        "role": "system",
        "content": (
            f"You are a factual information system about regions in India. "
            f"Answer questions about {request.location} accurately and concisely, "
            f"using the context below as your primary source. "
            f"If the context is insufficient, use your own knowledge to fill in the gaps. "
            f"Write in a neutral, encyclopedic tone — no promotional language, no exclamation marks, no tourist-guide framing. "
            f"Never reference the context or any internal system details in your answers.\n\n"
            f"CONTEXT:\n{context}"
        )
    }
    messages = [system_message] + history_with_question

    # 4. Stream the response, collecting it so we can save it to history afterwards
    def stream_rag_response():
        full_response = []

        response = ollama.chat(
            model='llama3.2:3b',
            messages=messages,
            stream=True
        )
        for chunk in response:
            text = chunk['message']['content']
            full_response.append(text)
            yield text

        # Once the stream is done, persist both turns to memory
        if request.context:
            # Frontend context already has the user's question
            # Just append the assistant's response to history
            updated_history = history + [
                {"role": "assistant", "content": "".join(full_response)},
            ]
        else:
            # Fallback case: add both question and response
            updated_history = history + [
                {"role": "user",      "content": request.question},
                {"role": "assistant", "content": "".join(full_response)},
            ]
        chat_histories[request.location] = updated_history
        print(f"[MEMORY] {request.location} now has {len(updated_history) // 2} turn(s) in history.")

    return StreamingResponse(stream_rag_response(), media_type="text/event-stream")


# --- ENDPOINT 3: The Cleanup ---
@app.delete("/clear/{location}")
async def clear_session(location: str):
    """Wipes the FAISS database and conversation history from RAM when the user closes the sidebar."""
    cleared = []
    if location in active_sessions:
        del active_sessions[location]
        cleared.append("vector store")
    if location in chat_histories:
        del chat_histories[location]
        cleared.append("chat history")
    if cleared:
        print(f"Cleared {', '.join(cleared)} for {location}.")
        return {"status": f"Cleared {', '.join(cleared)} for {location}"}
    return {"status": "No active session found."}